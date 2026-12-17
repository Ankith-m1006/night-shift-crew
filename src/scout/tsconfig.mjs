// Scan JSON with comments without interpreting punctuation inside quoted strings.
export function cleanTsconfig(text) {
  const out = [];
  let comma = -1;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (text.startsWith("//", i)) {
      while (i + 1 < text.length && !"\r\n".includes(text[i + 1])) i++;
      out.push(" ");
    } else if (text.startsWith("/*", i)) {
      const end = text.indexOf("*/", i + 2);
      if (end < 0) throw new SyntaxError("Unterminated tsconfig comment");
      i = end + 1;
      out.push(" ");
    } else if (c === '"') {
      const start = i;
      while (++i < text.length && text[i] !== '"') {
        if (text[i] === "\\") i++;
      }
      out.push(text.slice(start, i + 1));
      comma = -1;
    } else {
      if (comma >= 0 && (c === "}" || c === "]")) out[comma] = "";
      if (!" \t\r\n".includes(c)) comma = c === "," ? out.length : -1;
      out.push(c);
    }
  }
  return out.join("");
}
