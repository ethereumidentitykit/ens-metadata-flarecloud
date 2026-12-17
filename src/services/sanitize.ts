export const SANITIZER_VERSION = "2"; // BUMP THIS WHEN SVG SANITIZER POLICY CHANGES

const DANGEROUS_TAGS =
  "script, foreignObject, iframe, object, embed, link, meta, form, input, textarea, button, base";

const URL_ATTRS = new Set(["href", "xlink:href", "src", "action", "formaction"]);
const DANGEROUS_SCHEMES = /^(javascript|vbscript|data|file):/;
const SAFE_EMBEDDED_IMAGE = /^data:image\/(?:png|jpe?g|gif|webp);base64,[a-z0-9+/=\s]+$/i;
const EMBEDDED_SVG_PREFIX = /^data:image\/svg\+xml;base64,/i;
const MAX_EMBEDDED_SVG_CHARS = 256 * 1024;
const MAX_BACKGROUND_LAYERS = 32;
const ASCII_WHITESPACE_AND_C0 = /[\u0000-\u0020]+/g;
const NAMED_HTML_REFS = new Map([
  ["colon", ":"],
  ["newline", "\n"],
  ["tab", "\t"],
]);

function decodeHtmlCharRefs(value: string): string {
  return value.replace(
    /&(#x[0-9a-f]+|#\d+|colon|newline|tab);?/gi,
    (match, ref: string) => {
      const lowerRef = ref.toLowerCase();
      if (!lowerRef.startsWith("#")) {
        return NAMED_HTML_REFS.get(lowerRef) ?? match;
      }

      const codePoint = lowerRef.startsWith("#x")
        ? Number.parseInt(lowerRef.slice(2), 16)
        : Number.parseInt(lowerRef.slice(1), 10);
      if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) {
        return match;
      }

      try {
        return String.fromCodePoint(codePoint);
      } catch {
        return match;
      }
    },
  );
}

function normalizeUrlForSchemeCheck(value: string): string {
  return decodeHtmlCharRefs(value).toLowerCase().replace(ASCII_WHITESPACE_AND_C0, "");
}

function hasDangerousScheme(value: string): boolean {
  return DANGEROUS_SCHEMES.test(normalizeUrlForSchemeCheck(value));
}

function rasterLayers(css: string): string[] | null {
  const background = /(?:^|;)\s*background-image\s*:\s*/i.exec(css);
  if (!background) return null;
  // Commas and semicolons are also part of a data URI. Consume whole url()
  // tokens and reject the entire stack if any layer is unsupported.
  const url = /url\(\s*(["']?)(data:[^"'()\s]+)\1\s*\)\s*([,;]|$)\s*/iy;
  url.lastIndex = background.index + background[0].length;
  const layers: string[] = [];
  while (layers.length < MAX_BACKGROUND_LAYERS) {
    const match = url.exec(css);
    if (!match?.[2] || !SAFE_EMBEDDED_IMAGE.test(match[2])) return null;
    layers.push(match[2]);
    if (match[3] !== ",") return layers;
  }
  return null;
}

// Some avatars use an empty SVG with a stack of raster CSS backgrounds as
// their <image>. Extract only those URLs, never the nested markup or CSS.
function rasterBackgrounds(el: Element): string | null {
  const uri = el.getAttribute("href") ?? el.getAttribute("xlink:href");
  if (!uri || uri.length > MAX_EMBEDDED_SVG_CHARS) return null;
  const prefix = EMBEDDED_SVG_PREFIX.exec(uri);
  if (!prefix) return null;

  let svg: string;
  try {
    svg = atob(uri.slice(prefix[0].length)).trim();
  } catch {
    return null;
  }
  if (!/^<svg\s[^<>]*(?:\/>|>\s*<\/svg>)$/.test(svg)) return null;
  const style = /\sstyle\s*=\s*(?:"([^"]*)"|'([^']*)')/.exec(svg);
  const css = style?.[1] ?? style?.[2];
  if (!css) return null;
  const layers = rasterLayers(css);
  if (!layers) return null;

  let geometry = "";
  for (const name of ["x", "y", "width", "height"]) {
    const value = el.getAttribute(name);
    if (value === null) continue;
    if (value.length > 32 || !/^-?\d+(?:\.\d+)?(?:px|%)?$/.test(value)) return null;
    geometry += ` ${name}="${value}"`;
  }
  const rendering = /(?:^|;)\s*image-rendering\s*:\s*pixelated\s*(?:;|$)/i.test(css)
    ? ' image-rendering="pixelated"'
    : "";
  // CSS paints the first background on top. SVG paints the last image on top.
  return layers.reverse()
    .map((href) => `<image${geometry}${rendering} href="${href}"/>`)
    .join("");
}

class RemoveElement {
  element(el: Element) {
    el.remove();
  }
}

class SanitizeAttributes {
  element(el: Element) {
    const isImage = el.tagName.toLowerCase() === "image";
    const images = isImage && rasterBackgrounds(el);
    if (images) {
      el.replace(images, { html: true });
      return;
    }

    for (const [name, value] of [...el.attributes]) {
      if (name === undefined) continue;
      if (/^on/i.test(name)) {
        el.removeAttribute(name);
        continue;
      }
      const attr = name.toLowerCase();
      if (!URL_ATTRS.has(attr) || value === undefined) continue;
      if (
        isImage &&
        (attr === "href" || attr === "xlink:href" || attr === "src") &&
        SAFE_EMBEDDED_IMAGE.test(value)
      ) continue;
      if (hasDangerousScheme(value)) el.removeAttribute(name);
    }
  }
}

function sanitizeResponse(res: Response): Response {
  return new HTMLRewriter()
    .on(DANGEROUS_TAGS, new RemoveElement())
    .on("*", new SanitizeAttributes())
    .transform(res);
}

export async function sanitizeSvg(svg: string): Promise<string> {
  return sanitizeResponse(
    new Response(svg, { headers: { "content-type": "text/html; charset=utf-8" } }),
  ).text();
}

export function sanitizeSvgStream(
  src: ReadableStream<Uint8Array>,
): ReadableStream<Uint8Array> {
  const out = sanitizeResponse(
    new Response(src, { headers: { "content-type": "text/html; charset=utf-8" } }),
  );
  if (!out.body) throw new Error("HTMLRewriter returned empty body");
  return out.body;
}
