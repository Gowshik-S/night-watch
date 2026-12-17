/**
 * Builds a small fake PDF with `pages` page objects, padded with a comment to at least
 * `minBytes`. It only has to look like a PDF to the demo shop (header and page objects).
 */
export function buildFakePdf(pages: number, minBytes = 0): Buffer {
  const count = Math.max(1, Math.floor(pages));
  const objects = Array.from(
    { length: count },
    (_, i) => `${String(i + 3)} 0 obj << /Type /Page /Parent 2 0 R >> endobj`,
  );
  const head = [
    "%PDF-1.7",
    "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
    `2 0 obj << /Type /Pages /Count ${String(count)} >> endobj`,
    ...objects,
  ].join("\n");
  const tail = "\n%%EOF\n";
  const padding = Math.max(0, minBytes - head.length - tail.length - 2);
  return Buffer.from(`${head}\n%${"x".repeat(padding)}${tail}`, "latin1");
}
