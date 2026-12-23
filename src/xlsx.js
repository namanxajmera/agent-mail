// Reads Excel files in the browser. pages.ts puts this in the mail page's script.
// Files come from strangers: sizes are limited, nothing is fetched or calculated, and the result is only text.

const MAX_PART = 40_000_000, MAX_ROWS = 1000, MAX_COLS = 100;

/** Opens an .xlsx file. Returns its sheets in order, each with a `read` that gives its rows. Hidden sheets are included. */
async function openXlsx(buffer) {
  const part = unzip(buffer);
  const xml = async (path) => {
    const text = await part(path);
    if (text === null) return null;
    // Excel never writes a DTD. One could define entities that grow without end.
    if (/<!DOCTYPE/i.test(text)) throw new Error("This spreadsheet could not be read.");
    const doc = new DOMParser().parseFromString(text, "application/xml");
    if (all(doc, "parsererror").length) throw new Error("This spreadsheet could not be read.");
    return doc;
  };
  /** The files a part refers to, by relationship ID. */
  const links = async (path) => {
    const at = path.lastIndexOf("/") + 1, doc = await xml(path.slice(0, at) + "_rels/" + path.slice(at) + ".rels");
    return new Map((doc ? all(doc, "Relationship") : []).filter((r) => r.getAttribute("TargetMode") !== "External").map((r) =>
      [r.getAttribute("Id"), { type: r.getAttribute("Type").split("/").pop(), path: new URL(r.getAttribute("Target"), "file:///" + path).pathname.slice(1) }]));
  };
  const main = [...(await links("")).values()].find((l) => l.type === "officeDocument")?.path ?? "xl/workbook.xml";
  const workbook = await xml(main);
  if (!workbook) throw new Error("This spreadsheet could not be read.");
  const parts = await links(main), pathOf = (type) => [...parts.values()].find((l) => l.type === type)?.path;
  const [strings, styles] = await Promise.all(["sharedStrings", "styles"].map((type) => pathOf(type) && xml(pathOf(type))));
  const book = {
    strings: strings ? all(strings, "si").map(textOf) : [],
    styles: styles ? readStyles(styles) : [],
    is1904: /^(1|true)$/.test(all(workbook, "workbookPr")[0]?.getAttribute("date1904")),
  };
  return all(workbook, "sheet").map((s) => {
    const target = parts.get([...s.attributes].find((a) => a.localName === "id" && a.prefix)?.value);
    return {
      name: s.getAttribute("name"), isHidden: /hidden/i.test(s.getAttribute("state")),
      read: async () => {
        const doc = target?.type === "worksheet" && await xml(target.path);
        if (!doc) throw new Error("This sheet has no cells to show.");
        return readSheet(doc, book);
      },
    };
  });
}

/** Returns a function that gives a file in the zip as text, or null when it is not there. */
function unzip(buffer) {
  const view = new DataView(buffer), files = new Map(), broken = "This spreadsheet is damaged or locked with a password.";
  let end = buffer.byteLength - 22;
  while (end >= 0 && view.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw new Error(broken);
  let at = view.getUint32(end + 16, true);
  for (let n = view.getUint16(end + 10, true); n > 0 && at + 46 <= end && view.getUint32(at, true) === 0x02014b50; n--) {
    const nameLength = view.getUint16(at + 28, true);
    files.set(new TextDecoder().decode(new Uint8Array(buffer, at + 46, nameLength)),
      { isPacked: view.getUint16(at + 10, true) === 8, length: view.getUint32(at + 20, true), start: view.getUint32(at + 42, true) });
    at += 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
  }
  return async (path) => {
    const file = files.get(path);
    if (!file) return null;
    if (file.start + 30 > buffer.byteLength) throw new Error(broken);
    const start = file.start + 30 + view.getUint16(file.start + 26, true) + view.getUint16(file.start + 28, true);
    let stream = new Blob([buffer.slice(start, start + file.length)]).stream();
    if (file.isPacked) stream = stream.pipeThrough(new DecompressionStream("deflate-raw"));
    // The sizes in a zip can lie, so what comes out is counted.
    const reader = stream.getReader(), decoder = new TextDecoder();
    let [text, total] = ["", 0];
    for (;;) {
      const { done, value } = await reader.read().catch(() => { throw new Error(broken); });
      if (done) return text + decoder.decode();
      if ((total += value.byteLength) > MAX_PART) {
        reader.cancel().catch(() => {});
        throw new Error("This spreadsheet is too large to show here. Download it to open it.");
      }
      text += decoder.decode(value, { stream: true });
    }
  };
}

const all = (node, name) => [...node.getElementsByTagNameNS("*", name)];
const child = (node, name) => [...node.children].find((c) => c.localName === name);
/** The text of a string item, without the pronunciation hints that Japanese files carry. */
const textOf = (node) => all(node, "t").filter((t) => t.parentNode.localName !== "rPh").map((t) => t.textContent).join("");

/** Number formats that files name only by ID. */
const FORMATS = { 1: "0", 2: "0.00", 3: "#,##0", 4: "#,##0.00", 9: "0%", 10: "0.00%", 11: "0.00E+00", 14: "yyyy-mm-dd", 15: "d-mmm-yy", 16: "d-mmm", 17: "mmm-yy", 18: "h:mm AM/PM", 19: "h:mm:ss AM/PM",
  20: "h:mm", 21: "h:mm:ss", 22: "yyyy-mm-dd h:mm", 37: "#,##0;(#,##0)", 38: "#,##0;(#,##0)", 39: "#,##0.00;(#,##0.00)", 40: "#,##0.00;(#,##0.00)", 45: "mm:ss", 46: "[h]:mm:ss", 47: "mm:ss", 48: "0.0E+0" };

/** The number format and weight of each cell style. */
function readStyles(doc) {
  const custom = new Map(all(doc, "numFmts").flatMap((f) => [...f.children]).map((f) => [f.getAttribute("numFmtId"), f.getAttribute("formatCode") ?? ""]));
  const fonts = [...(all(doc, "fonts")[0]?.children ?? [])].map((f) => { const b = child(f, "b"); return !!b && !/^(0|false)$/.test(b.getAttribute("val")); });
  return [...(all(doc, "cellXfs")[0]?.children ?? [])].map((x) => {
    const id = x.getAttribute("numFmtId");
    return { format: custom.get(id) ?? FORMATS[id] ?? "", isBold: !!fonts[x.getAttribute("fontId")] };
  });
}

/** The cells of a sheet that hold something: [{ number, cells: [{ col, text, isNumber, isBold }] }]. */
function readSheet(doc, { strings, styles, is1904 }) {
  const rows = [];
  let [number, width, isCut] = [0, 0, false];
  for (const row of all(doc, "row")) {
    number = Number(row.getAttribute("r")) || number + 1;
    const cells = [];
    let col = -1;
    for (const c of row.children) {
      const letters = c.getAttribute("r")?.match(/^[A-Z]{1,3}/)?.[0];
      col = letters ? [...letters].reduce((n, l) => n * 26 + l.charCodeAt(0) - 64, 0) - 1 : col + 1;
      const type = c.getAttribute("t"), value = child(c, "v")?.textContent ?? "", style = styles[c.getAttribute("s") ?? 0];
      const formula = child(c, "f")?.textContent;
      const isNumber = (!type || type === "n") && value !== "" && Number.isFinite(Number(value));
      const text = type === "s" ? strings[value] ?? "" : type === "inlineStr" ? textOf(c) : type === "b" ? (value === "1" ? "TRUE" : "FALSE")
        : isNumber ? formatNumber(Number(value), style?.format ?? "", is1904) : value || (formula ? "=" + formula : "");
      if (!text) continue;
      if (col >= MAX_COLS || rows.length >= MAX_ROWS) { isCut = true; break; }
      cells.push({ col, text, isNumber, isBold: !!style?.isBold });
      width = Math.max(width, col + 1);
    }
    if (rows.length >= MAX_ROWS && isCut) break;
    if (cells.length) rows.push({ number, cells });
  }
  return { rows, width, isCut };
}

const columnName = (n) => (n >= 26 ? columnName(Math.floor(n / 26) - 1) : "") + String.fromCharCode(65 + n % 26);

/** A number as Excel shows it, for the common formats. Any other format gives the plain number, so no value is ever hidden. */
function formatNumber(value, code, is1904) {
  const plain = String(Number(value.toPrecision(11)));
  const sections = code.match(/(?:"[^"]*"|\\.|\[[^\]]*\]|[^;])+/g) ?? [];
  const hasNegative = value < 0 && sections.length > 1;
  // [$€-407] is a currency sign, "text" and \x are literal, _x and *x are only spacing. Literals wait in `kept`, out of the way.
  const kept = [];
  const keep = (text) => String.fromCharCode(0xe000 + kept.push(text) - 1);
  const section = (sections[hasNegative ? 1 : value === 0 && sections.length > 2 ? 2 : 0] ?? "")
    .replace(/"([^"]*)"|\\(.)|\[\$([^\]-]*)[^\]]*\]|[_*]./g, (_, quoted, escaped, currency) => keep(quoted ?? escaped ?? currency ?? ""));
  if (/\[[<>=]/.test(code) || /general|@/i.test(section)) return plain;
  const restore = (text) => text.replace(/[\ue000-\uf8ff]/g, (c) => kept[c.charCodeAt(0) - 0xe000] ?? "").trim();
  const pattern = section.replace(/\[(?!h+\]|m+\]|s+\])[^\]]*\]/gi, "");
  if (/[ymdhs]/i.test(pattern)) return restore(formatDate(value, pattern, is1904)) || plain;

  const digits = pattern.match(/[#0?][#0?,]*(\.[#0?]*)?(E[+-]0+)?/i);
  if (!digits) return restore(pattern) && value === 0 ? restore(pattern) : plain;
  if (/^\s*[#?0]+\s*\/|\/\s*[#?0\d]/.test(pattern)) return plain;
  const [whole, fraction = ""] = digits[0].replace(/E.*/i, "").split(".");
  const most = Math.min(fraction.length, 20), least = Math.min((fraction.match(/0/g) ?? []).length, 20);
  let n = Math.abs(value) * (pattern.includes("%") ? 100 : 1) / 1000 ** (whole.match(/,*$/)[0].length);
  // Removes the noise of binary fractions, so that 1.005 rounds as in Excel.
  n = Number(n.toPrecision(15));
  // Without a 0 in the format a zero has no digits: accounting formats show it as "-".
  const shown = !n && !/0/.test(digits[0]) ? "" : digits[2] ? n.toExponential(most).replace(/e([+-])(\d)$/, "E$10$2").replace("e", "E")
    : n.toLocaleString("en-US", { minimumFractionDigits: least, maximumFractionDigits: most, minimumIntegerDigits: Math.min(Math.max((whole.match(/0/g) ?? []).length, 1), 21), useGrouping: /[#0?],+[#0?]/.test(whole) });
  const isMinus = value < 0 && !hasNegative && /[1-9]/.test(shown);
  return (isMinus ? "-" : "") + restore(pattern.slice(0, digits.index) + shown + pattern.slice(digits.index + digits[0].length)) || plain;
}

/** A day count since 1900 (or 1904) as a date, a time or both. */
function formatDate(value, pattern, is1904) {
  // Excel counts a 29 February 1900 that never was.
  const days = is1904 ? value + 1462 : value < 60 ? value + 1 : value;
  const d = new Date(Date.UTC(1899, 11, 30) + Math.round(days * 86400) * 1000);
  if (value < 0 || Number.isNaN(d.getTime()) || d.getUTCFullYear() > 9999) return "";
  const name = (options) => d.toLocaleDateString("en-US", { timeZone: "UTC", ...options });
  const two = (n, token) => String(n).padStart(Math.min(token.length, 2), "0");
  const isHalfDay = /AM\/PM|A\/P/i.test(pattern), hours = d.getUTCHours(), seconds = Math.round(value * 86400);
  const tokens = pattern.match(/\[[hms]+\]|AM\/PM|A\/P|y+|m+|d+|h+|s+(?:\.0+)?|[^]/gi);
  const kinds = tokens.filter((t) => /^\[?[ymdhs]/i.test(t));
  let k = -1;
  return tokens.map((token) => {
    const t = token.toLowerCase();
    if (/^a/.test(t) && t.includes("/")) return hours < 12 ? "AM" : "PM";
    if (!/^\[?[ymdhs]/.test(t)) return token;
    k++;
    if (t[0] === "[") return String(Math.floor(seconds / { h: 3600, m: 60, s: 1 }[t[1]]));
    if (t[0] === "y") return t.length > 2 ? String(d.getUTCFullYear()) : String(d.getUTCFullYear()).slice(-2);
    if (t[0] === "d") return t.length > 2 ? name({ weekday: t.length > 3 ? "long" : "short" }) : two(d.getUTCDate(), t);
    if (t[0] === "h") return two(isHalfDay ? hours % 12 || 12 : hours, t);
    if (t[0] === "s") return two(d.getUTCSeconds(), t.split(".")[0]);
    // m is minutes next to hours or seconds, and months anywhere else.
    if (t.length < 3 && (/^\[?h/i.test(kinds[k - 1]) || /^\[?s/i.test(kinds[k + 1]))) return two(d.getUTCMinutes(), t);
    return t.length > 2 ? name({ month: t.length === 3 ? "short" : "long" }).slice(0, t.length === 5 ? 1 : undefined) : two(d.getUTCMonth() + 1, t);
  }).join("");
}
