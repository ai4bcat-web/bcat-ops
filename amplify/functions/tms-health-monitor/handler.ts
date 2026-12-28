/**
 * TMS health monitor. Each run answers "is everything working?" from outside the thing being checked, and posts
 * to the alert channel only when the answer changes (see _shared/healthState.ts).
 *
 *  - Twilio: the account auth token still works (a changed token silently rejected every text and call once).
 *  - Dispatch inbound: every text and call Twilio received in the last 6 hours is stored in dispatch.
 *  - Dispatch webhook: no signature / secret rejections in the last 10 minutes.
 *  - Lambdas: no function in this stack is mostly failing (3+ errors and at least half its calls, last 15 min).
 *  - Schedulers: the five-minute dispatch nudge has run in the last 20 minutes.
 *  - Deploys: the latest finished Amplify deploy of main did not fail.
 * A check that cannot run is itself an alert.
 */
import { DynamoDBClient } from '@aws-sdk/client-dynamodb'
import { CloudWatchClient, GetMetricDataCommand, type MetricDataQuery } from '@aws-sdk/client-cloudwatch'
import { CloudWatchLogsClient, FilterLogEventsCommand } from '@aws-sdk/client-cloudwatch-logs'
import { LambdaClient, ListFunctionsCommand } from '@aws-sdk/client-lambda'
import { AmplifyClient, ListJobsCommand } from '@aws-sdk/client-amplify'
import { SSMClient, GetParameterCommand, PutParameterCommand } from '@aws-sdk/client-ssm'
import { DispatchStore, tablesFromEnv } from '../_shared/dispatchStore'
import { loadDispatchConfig, type DispatchConfig } from '../_shared/dispatchConfig'
import { basicAuth } from '../_shared/twilio'
import { evaluate, type CheckResult, type HealthState } from '../_shared/healthState'

const ALERT_CHANNEL = process.env.ALERT_CHANNEL_ID || 'C0D0HB6H6H3'
const STATE_PARAM = '/bcat/health/state'
const SLACK_BOT_TOKEN = process.env.SLACK_BOT_TOKEN ?? ''
const APP_ID = process.env.AMPLIFY_APP_ID || 'd3dejqzs77khq6'
const BRANCH = process.env.AMPLIFY_BRANCH_NAME || 'main'
const MIN = 60_000
// Lambdas whose errors are not outages: workflow-agent answers signed-in users and its errors are their permission refusals
// (LIST_EXCEPTIONS "Forbidden"); tracking-automation has failed every run since before 11/28 (AccessDenied invoking tms-tracking-actions)
// and its sweep is switched off in Settings, so fixing it is a decision, not an alert. Override with HEALTH_IGNORE_LAMBDAS (comma list).
const IGNORE_LAMBDAS = (process.env.HEALTH_IGNORE_LAMBDAS ?? 'workflowagent,trackingautomation').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean)

const cw = new CloudWatchClient({})
const logs = new CloudWatchLogsClient({})
const lambda = new LambdaClient({})
const ssm = new SSMClient({})

const ok = (key: string, title: string): CheckResult => ({ key, ok: true, title, detail: '' })
const fail = (key: string, title: string, detail: string): CheckResult => ({ key, ok: false, title, detail })

async function twilioGet(cfg: DispatchConfig, path: string, query: Record<string, string>): Promise<{ status: number; json: any }> {
  const qs = new URLSearchParams(query).toString()
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${cfg.accountSid}/${path}${qs ? `?${qs}` : ''}`, { headers: { Authorization: basicAuth(cfg) } })
  return { status: res.status, json: await res.json().catch(() => ({})) }
}

async function twilioAuth(cfg: DispatchConfig): Promise<CheckResult> {
  const title = 'Twilio auth token is no longer valid'
  if (!cfg.authToken) return ok('twilio-auth', title)
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${cfg.accountSid}.json`, {
    headers: { Authorization: 'Basic ' + Buffer.from(`${cfg.accountSid}:${cfg.authToken}`).toString('base64') },
  })
  if (res.status === 200) return ok('twilio-auth', title)
  return fail('twilio-auth', title, `Twilio answered ${res.status} to the saved auth token, so every inbound text and call to the dispatch number is being rejected. Put the current token (Twilio console > Account > API keys & auth tokens) in SSM ${process.env.DISPATCH_PARAM_PATH}/TWILIO_AUTH_TOKEN and restart dispatch-twilio-webhook.`)
}

/** Everything Twilio received for the dispatch number in the last 6 hours (minus the last 4 minutes) must be stored. */
async function inboundStored(cfg: DispatchConfig, store: DispatchStore, now: number): Promise<CheckResult[]> {
  const since = new Date(now - 6 * 60 * MIN)
  const day = since.toISOString().slice(0, 10)
  const missing: string[] = []
  const msgs = await twilioGet(cfg, 'Messages.json', { To: cfg.dispatchNumber, 'DateSent>=': day, PageSize: '200' })
  if (msgs.status !== 200) return [fail('inbound-stored', 'Dispatch inbound check cannot read Twilio', `Twilio messages answered ${msgs.status}`)]
  for (const m of (msgs.json.messages ?? []) as any[]) {
    const at = Date.parse(m.date_sent)
    if (!(at >= since.getTime() && at <= now - 4 * MIN) || m.direction !== 'inbound') continue
    if (!(await store.findMessageByTwilioSid(m.sid))) missing.push(`text from ${m.from} at ${m.date_sent}`)
  }
  const calls = await twilioGet(cfg, 'Calls.json', { To: cfg.dispatchNumber, 'StartTime>=': day, PageSize: '200' })
  if (calls.status === 200) {
    for (const c of (calls.json.calls ?? []) as any[]) {
      const at = Date.parse(c.start_time)
      if (!(at >= since.getTime() && at <= now - 4 * MIN)) continue
      if (!(await store.findMessageByTwilioSid(c.sid))) missing.push(`call from ${c.from} at ${c.start_time}`)
    }
  }
  const title = 'Texts or calls to dispatch are not reaching the TMS'
  return [missing.length === 0 ? ok('inbound-stored', title)
    : fail('inbound-stored', title, `${missing.length} received by Twilio but not in dispatch or Slack: ${missing.slice(0, 5).join('; ')}${missing.length > 5 ? '; …' : ''}`)]
}

async function webhookRejects(now: number): Promise<CheckResult> {
  const title = 'Dispatch webhook is rejecting Twilio requests'
  const name = process.env.DISPATCH_WEBHOOK_FUNCTION_NAME
  if (!name) return ok('webhook-rejects', title)
  const r = await logs.send(new FilterLogEventsCommand({
    logGroupName: `/aws/lambda/${name}`, startTime: now - 10 * MIN, limit: 50,
    filterPattern: '?"bad signature" ?"bad secret" ?"foreign account"',
  })).catch((e) => { if (String(e).includes('ResourceNotFound')) return { events: [] }; throw e })
  const n = r.events?.length ?? 0
  return n >= 2 ? fail('webhook-rejects', title, `${n} requests refused in the last 10 minutes (bad signature / secret). Usually a changed Twilio auth token or webhook secret.`) : ok('webhook-rejects', title)
}

async function lambdaHealth(now: number): Promise<CheckResult[]> {
  const own = process.env.AWS_LAMBDA_FUNCTION_NAME ?? ''
  const prefix = own.split('-').slice(0, 3).join('-') + '-'
  const names: string[] = []
  let marker: string | undefined
  do {
    const page = await lambda.send(new ListFunctionsCommand({ Marker: marker }))
    for (const f of page.Functions ?? []) if (f.FunctionName?.startsWith(prefix) && f.FunctionName !== own && !IGNORE_LAMBDAS.some((x) => f.FunctionName!.toLowerCase().includes(`-${x}`))) names.push(f.FunctionName)
    marker = page.NextMarker
  } while (marker)
  const out: CheckResult[] = []
  const stat = (id: string, metric: string, fn: string, period: number): MetricDataQuery => ({
    Id: id, ReturnData: true,
    MetricStat: { Metric: { Namespace: 'AWS/Lambda', MetricName: metric, Dimensions: [{ Name: 'FunctionName', Value: fn }] }, Period: period, Stat: 'Sum' },
  })
  const start = new Date(now - 15 * MIN); const end = new Date(now)
  for (let i = 0; i < names.length; i += 200) {
    const chunk = names.slice(i, i + 200)
    const queries = chunk.flatMap((fn, j) => [stat(`e${j}`, 'Errors', fn, 900), stat(`i${j}`, 'Invocations', fn, 900)])
    const res = await cw.send(new GetMetricDataCommand({ MetricDataQueries: queries, StartTime: start, EndTime: end }))
    const sum = (id: string) => (res.MetricDataResults?.find((r) => r.Id === id)?.Values ?? []).reduce((a, b) => a + b, 0)
    chunk.forEach((fn, j) => {
      const errors = sum(`e${j}`); const calls = sum(`i${j}`)
      const label = fn.slice(prefix.length).replace(/lambda.*$/i, '').replace(/-[A-Za-z0-9]{8,}$/, '')
      const title = `Lambda failing: ${label}`
      out.push(errors >= 3 && errors >= calls * 0.5
        ? fail(`lambda:${fn}`, title, `${errors} errors in ${calls} calls over the last 15 minutes. CloudWatch log group /aws/lambda/${fn}`)
        : ok(`lambda:${fn}`, title))
    })
  }
  // The five-minute dispatch nudge must keep running.
  const nudge = names.find((n) => /dispatchnudge/i.test(n))
  if (nudge) {
    const res = await cw.send(new GetMetricDataCommand({ MetricDataQueries: [stat('n', 'Invocations', nudge, 1200)], StartTime: new Date(now - 20 * MIN), EndTime: end }))
    const calls = (res.MetricDataResults?.[0]?.Values ?? []).reduce((a, b) => a + b, 0)
    out.push(calls > 0 ? ok('scheduler:dispatch-nudge', 'Dispatch nudge has stopped running') : fail('scheduler:dispatch-nudge', 'Dispatch nudge has stopped running', 'No runs in the last 20 minutes (it should run every 5). Unanswered driver texts will not be flagged.'))
  }
  return out
}

async function deploy(): Promise<CheckResult> {
  const title = 'Latest TMS deploy failed'
  const r = await new AmplifyClient({}).send(new ListJobsCommand({ appId: APP_ID, branchName: BRANCH, maxResults: 5 }))
  const last = (r.jobSummaries ?? []).find((j) => j.status === 'SUCCEED' || j.status === 'FAILED')
  if (!last || last.status === 'SUCCEED') return ok('deploy', title)
  return fail('deploy', title, `Amplify job ${last.jobId} on ${BRANCH} failed (${(last.commitMessage ?? '').split('\n')[0].slice(0, 120)}). The site is still on the previous version.`)
}

async function safely(name: string, run: () => Promise<CheckResult | CheckResult[]>): Promise<CheckResult[]> {
  try { const r = await run(); return Array.isArray(r) ? r : [r] } catch (err) {
    return [fail(`check:${name}`, `Health check "${name}" cannot run`, String(err).slice(0, 300))]
  }
}

async function readState(): Promise<HealthState> {
  try { return JSON.parse((await ssm.send(new GetParameterCommand({ Name: STATE_PARAM }))).Parameter?.Value ?? '{}') } catch { return {} }
}

async function post(text: string): Promise<void> {
  const res = await fetch('https://slack.com/api/chat.postMessage', {
    method: 'POST', headers: { 'Content-Type': 'application/json; charset=utf-8', Authorization: `Bearer ${SLACK_BOT_TOKEN}` },
    body: JSON.stringify({ channel: ALERT_CHANNEL, text }),
  })
  const j = await res.json() as { ok?: boolean; error?: string }
  if (!j.ok) throw new Error(`slack: ${j.error}`)
}

export const handler = async () => {
  if (!SLACK_BOT_TOKEN || SLACK_BOT_TOKEN === 'disabled-on-dev') { console.log('[health] no Slack token (dev stack): skipping'); return }
  const now = Date.now()
  const cfg = await loadDispatchConfig()
  const store = process.env.MESSAGE_TABLE_NAME ? new DispatchStore(new DynamoDBClient({}), tablesFromEnv()) : null
  const results = (await Promise.all([
    cfg ? safely('twilio-auth', () => twilioAuth(cfg)) : Promise.resolve([fail('twilio-config', 'Dispatch Twilio config is missing', `No parameters under ${process.env.DISPATCH_PARAM_PATH}`)]),
    cfg && store ? safely('inbound-stored', () => inboundStored(cfg, store, now)) : Promise.resolve([]),
    safely('webhook-rejects', () => webhookRejects(now)),
    safely('lambdas', () => lambdaHealth(now)),
    safely('deploy', () => deploy()),
  ])).flat()
  const prev = await readState()
  const { posts, next } = evaluate(prev, results, new Date(now).toISOString())
  for (const p of posts) await post(p.text).catch((e) => console.error('[health] post failed', String(e)))
  if (JSON.stringify(prev) !== JSON.stringify(next)) {
    await ssm.send(new PutParameterCommand({ Name: STATE_PARAM, Value: JSON.stringify(next), Type: 'String', Overwrite: true }))
  }
  console.log('[health] checks', results.length, 'failing', results.filter((r) => !r.ok).length, 'posted', posts.length)
}
