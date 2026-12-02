/**
 * A clean, modern copy of a PDF: every page copied into a brand-new document.
 *
 * Some customers' TMSs (Trans-Soft 7.x, PDF 1.3, "Outlines" catalogs) write rate confirmations that
 * parse everywhere here but make OTR's reader throw "Index and length must refer to a location
 * within the string (Parameter 'length')" -> HTTP 500 (PRO 20198, 2026-12-02). Copying the pages
 * into a fresh document drops the old catalog/outline/info structure and re-emits a standard file.
 * Used only as a one-shot retry after that exact error, never on the first attempt.
 */
import { PDFDocument } from 'pdf-lib'

export async function rebuildPdf(input: Uint8Array): Promise<Uint8Array> {
  // pdf-lib reads from offset 0 of the underlying buffer: hand it a copy with its own buffer.
  const copy = new Uint8Array(input.byteLength)
  copy.set(input)
  const src = await PDFDocument.load(copy, { ignoreEncryption: true, updateMetadata: false })
  const out = await PDFDocument.create()
  const pages = await out.copyPages(src, src.getPageIndices())
  for (const page of pages) out.addPage(page)
  if (out.getPageCount() === 0) throw new Error('PDF has no pages to copy')
  const saved = await out.save({ useObjectStreams: false })
  const exact = new Uint8Array(saved.byteLength)
  exact.set(saved)
  return exact
}
