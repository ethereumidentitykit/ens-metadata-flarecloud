import { describe, expect, it } from "vitest";
import { sanitizeSvg, sanitizeSvgStream } from "../../src/services/sanitize";

const encoder = new TextEncoder();

function svgData(svg: string): string {
  return `data:image/svg+xml;base64,${btoa(svg)}`;
}

async function sanitizeSvgViaStream(svg: string): Promise<string> {
  const input = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(svg));
      controller.close();
    },
  });

  return new Response(sanitizeSvgStream(input)).text();
}

const SANITIZERS = [
  ["string", sanitizeSvg],
  ["stream", sanitizeSvgViaStream],
] as const;

for (const [mode, sanitize] of SANITIZERS) {
  describe(`sanitizeSvg (${mode})`, () => {
    it("preserves benign SVG markup", async () => {
      const svg = '<svg xmlns="http://www.w3.org/2000/svg"><circle cx="5" cy="5" r="3"/></svg>';
      const clean = await sanitize(svg);
      expect(clean).toContain("<svg");
      expect(clean).toContain("<circle");
    });

    it("strips dangerous elements", async () => {
      const svg =
        '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script><foreignObject><div>bad</div></foreignObject><rect/></svg>';
      const clean = await sanitize(svg);
      expect(clean).not.toMatch(/<script/i);
      expect(clean).not.toMatch(/foreignObject/i);
      expect(clean).not.toContain("alert(1)");
      expect(clean).not.toContain("bad");
    });

    it("strips inline event handlers", async () => {
      const svg =
        '<svg xmlns="http://www.w3.org/2000/svg"><rect onclick="alert(1)" onload="alert(2)" width="10" height="10"/></svg>';
      const clean = await sanitize(svg);
      expect(clean).not.toMatch(/onclick/i);
      expect(clean).not.toMatch(/onload/i);
      expect(clean).not.toContain("alert(1)");
      expect(clean).not.toContain("alert(2)");
    });

    it.each([
      "javascript:alert(1)",
      "JaVaScRiPt:alert(1)",
      "&#74;avascript:alert(1)",
      "&#x4A;avascript:alert(1)",
      "jav&#97;script:alert(1)",
      "jav&#x61;script:alert(1)",
      "java\nscript:alert(1)",
      "java\rscript:alert(1)",
      "java\tscript:alert(1)",
      "javascript&colon;alert(1)",
      "java&newline;script:alert(1)",
      "java&tab;script:alert(1)",
      "vbscript:msgbox(1)",
      "vb&#x09;script:msgbox(1)",
      "data:text/html,<svg/>",
      "d&#97;ta:text/html,<svg/>",
      "file:///etc/passwd",
      "fi&#108;e:///etc/passwd",
    ])("strips dangerous URL values (%s)", async (href) => {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg"><a href="${href}"><rect/></a><image src="${href}"/></svg>`;
      const clean = await sanitize(svg);
      expect(clean).not.toMatch(/\s(?:href|src)=/i);
    });

    it.each([
      "https://example.com/avatar.svg",
      "ipfs://bafybeigdyrzt/avatar.svg",
      "/images/avatar.svg",
      "#avatar",
    ])("preserves benign URL values (%s)", async (href) => {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg"><a href="${href}"><rect/></a></svg>`;
      const clean = await sanitize(svg);
      expect(clean).toContain(`href="${href}"`);
    });

    it("preserves base64 raster data images embedded in image tags", async () => {
      const href = "data:image/png;base64,iVBORw0KGgo=";
      const svg = `<svg xmlns="http://www.w3.org/2000/svg"><image href="${href}" src="${href}"/></svg>`;
      const clean = await sanitize(svg);
      expect(clean).toContain(`href="${href}"`);
      expect(clean).toContain(`src="${href}"`);
    });

    it("strips data images outside image tags", async () => {
      const href = "data:image/png;base64,iVBORw0KGgo=";
      const svg = `<svg xmlns="http://www.w3.org/2000/svg"><a href="${href}"><rect/></a></svg>`;
      const clean = await sanitize(svg);
      expect(clean).not.toMatch(/\shref=/i);
    });

    it("preserves xlink:href raster data images embedded in image tags", async () => {
      const href = "data:image/png;base64,iVBORw0KGgo=";
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><image xlink:href="${href}"/></svg>`;
      const clean = await sanitize(svg);
      expect(clean).toContain(href);
    });

    it("strips arbitrary data:image/svg+xml even on image tags", async () => {
      const href = "data:image/svg+xml;base64,PHN2Zy8+";
      const svg = `<svg xmlns="http://www.w3.org/2000/svg"><image href="${href}"/></svg>`;
      const clean = await sanitize(svg);
      expect(clean).not.toMatch(/href=/i);
    });

    const top = "data:image/png;base64,iVBORw0KGgo=";
    const bottom = "data:image/png;base64,iVBORw0KGgoAAA==";
    const inner = svgData(
      `<svg xmlns="http://www.w3.org/2000/svg" onload="bad()" ` +
      `style="background-image:url(${top}), url('${bottom}');image-rendering:pixelated;"></svg>`,
    );

    it.each(["href", "xlink:href"])(
      "flattens only the raster backgrounds of an embedded SVG (%s)",
      async (attr) => {
        const clean = await sanitize(
          `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">` +
          `<image x="2" width="100" height="100" ${attr}="${inner}" onload="bad()"/></svg>`,
        );
        expect(clean).not.toMatch(/data:image\/svg|onload|style=/i);
        expect(clean.match(/href="[^"]+"/g)).toEqual([`href="${bottom}"`, `href="${top}"`]);
        expect(clean.match(/image-rendering="pixelated"/g)).toHaveLength(2);
        expect(clean.match(/x="2" width="100" height="100"/g)).toHaveLength(2);
      },
    );

    it("does not copy arbitrary geometry or expand embedded SVGs on links", async () => {
      const clean = await sanitize(
        `<svg><image width='1" onload="bad()' href="${inner}"/><a href="${inner}"/></svg>`,
      );
      expect(clean).not.toMatch(/href=|data:image/i);
    });

    it.each([
      "data:image/svg+xml;base64,%%%",
      svgData(`<svg style="background-image:url(${top})"><script>alert(1)</script></svg>`),
      svgData(`<svg style="background-image:url(${top}),url(https://example.com/image)"></svg>`),
      svgData('<svg style="background-image:url(data:image/svg+xml;base64,PHN2Zy8+)"></svg>'),
      svgData(`<svg style="background-image:${Array(33).fill(`url(${top})`).join(",")}"></svg>`),
    ])("rejects malformed or non-raster embedded content (%#)", async (href) => {
      const clean = await sanitize(`<svg><image width="10" height="10" href="${href}"/></svg>`);
      expect(clean).not.toMatch(/href=|script|url\(/i);
    });
  });
}
