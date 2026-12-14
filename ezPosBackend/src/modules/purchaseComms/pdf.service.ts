import type { Browser } from "puppeteer";

/**
 * Server-side PDF generation (migration 0101 / Phase P1): prints the
 * purchase order HTML (the SAME renderer the preview and print use) with
 * headless Chromium. A browser engine is required because pdfkit/jsPDF
 * cannot shape complex scripts — Bengali product/supplier names would
 * render incorrectly.
 *
 * The browser is a lazy singleton: Chromium starts on the first PDF
 * request, not at boot, so dev/test environments without the binary pay
 * nothing until a PDF is actually requested. Puppeteer is imported
 * dynamically for the same reason.
 *
 * Deployment note: the host needs Chromium's shared libraries (Linux:
 * libnss3/libatk/libgbm …, apt `chromium` deps) and a Bengali font
 * (e.g. fonts-noto-bengali) for correct PO rendering.
 */

const PDF_PAGE_TIMEOUT_MS = 30_000;

type BrowserFactory = () => Promise<Browser>;

async function defaultBrowserFactory(): Promise<Browser> {
  const puppeteer = (await import("puppeteer")).default;
  return puppeteer.launch({
    args: [
      // Headless containers/CI need these; harmless locally.
      "--no-sandbox",
      "--disable-dev-shm-usage",
      "--disable-gpu",
    ],
  });
}

let browserFactory: BrowserFactory = defaultBrowserFactory;
let browserPromise: Promise<Browser> | null = null;

function getBrowser(): Promise<Browser> {
  if (!browserPromise) {
    browserPromise = browserFactory().catch((err) => {
      // Do not cache failed launches — the next request retries after the
      // operator fixes the environment.
      browserPromise = null;
      console.error("[purchaseComms] PDF browser launch failed:", err);
      throw new Error(
        "PDF engine is unavailable on this server. Ask the administrator to install Chromium for PDF generation.",
      );
    });
  }
  return browserPromise;
}

/**
 * Renders a standalone HTML document to a PDF buffer (A4). Prefer
 * `purchaseComms.service.getPurchaseDocumentPdf` — this is the engine
 * boundary kept separate for testing.
 */
export async function renderHtmlToPdf(html: string): Promise<Buffer> {
  const browser = await getBrowser();
  const page = await browser.newPage();
  try {
    await page.setContent(html, {
      // Puppeteer 25 removed the networkidle waitUntils — and the PO
      // document needs none: every asset is inline (styles, data-URL logo).
      waitUntil: "load",
      timeout: PDF_PAGE_TIMEOUT_MS,
    });
    const pdf = await page.pdf({
      // The document carries its own @page A4 rule; preferCSSPageSize keeps
      // the printed output identical to the preview.
      printBackground: true,
      preferCSSPageSize: true,
      timeout: PDF_PAGE_TIMEOUT_MS,
    });
    return Buffer.from(pdf);
  } finally {
    await page.close();
  }
}

/** Test seam: swap in a fake browser (no Chromium needed in CI). */
export function setPdfBrowserFactoryForTests(
  factory: BrowserFactory | null,
): void {
  browserFactory = factory ?? defaultBrowserFactory;
  browserPromise = null;
}
