// Scan JSON with comments without interpreting punctuation inside quoted strings.
export function cleanTsconfig(text) {
  const out = [];
  let comma = -1;
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (text.startsWith("//", i)) {
      i += 2;
      while (i < text.length && !"\r\n".includes(text[i])) i++;
      out.push(" ");
    } else if (text.startsWith("/*", i)) {
      const end = text.indexOf("*/", i + 2);
      if (end < 0) throw new SyntaxError("Unterminated tsconfig comment");
      i = end + 2;
      out.push(" ");
    } else if (c === '"') {
      const start = i;
      i++;
      while (i < text.length) {
        const ch = text[i++];
        if (ch === '"') break;
        if (ch === "\\" && i < text.length) i++;
      }
      out.push(text.slice(start, i));
      comma = -1;
    } else {
      if (comma >= 0 && (c === "}" || c === "]")) out[comma] = "";
      if (!" \t\r\n".includes(c)) comma = c === "," ? out.length : -1;
      out.push(c);
      i++;
    }
  }
  return out.join("");
}
