import { Marked, type Tokens } from "marked";
import { icon } from "./icons";

export function escHtml(s: string): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function normalizeFileUri(href: string): string | null {
  const raw = String(href || "").trim();
  if (!raw) return null;
  if (/^file:\/\//i.test(raw)) {
    return raw;
  }
  // Windows path with leading slash e.g. /C:/Users/... or C:/Users/... or C:\Users\...
  if (/^\/?[a-zA-Z]:[\\/]/.test(raw)) {
    const cleaned = raw.replace(/^\/+/, "").replace(/\\/g, "/");
    return `file:///${cleaned}`;
  }
  // POSIX absolute path (only when it looks like a file path, not root-relative web route)
  if (/^\/(Users|home|var|tmp|opt|etc)\//.test(raw)) {
    return `file://${raw}`;
  }
  return null;
}

function isHttpUrl(href: string): boolean {
  return /^https?:\/\//i.test(String(href || "").trim());
}

const markedInstance = new Marked({
  gfm: true,
  breaks: true,
  pedantic: false,
});

markedInstance.use({
  renderer: {
    // Escape raw HTML from model output for safety
    html({ text }: Tokens.HTML | Tokens.Tag) {
      return escHtml(text);
    },

    code({ text, lang }: Tokens.Code) {
      const language = (lang || "").trim().split(/\s+/)[0] || "text";
      const encoded = encodeURIComponent(text);
      return `
        <div class="md-code-block">
          <div class="md-code-head">
            <span class="md-code-lang">${escHtml(language)}</span>
            <button type="button" class="md-code-copy" data-copy-code="${encoded}">${icon("copy", 13)}<span>复制</span></button>
          </div>
          <pre><code class="lang-${escHtml(language)}">${escHtml(text)}</code></pre>
        </div>
      `;
    },

    table(token: Tokens.Table) {
      const headCells = token.header
        .map((cell, i) => {
          const align = token.align[i] ? ` style="text-align:${token.align[i]}"` : "";
          return `<th${align}>${this.parser.parseInline(cell.tokens)}</th>`;
        })
        .join("");

      const bodyRows = token.rows
        .map((row) => {
          const cells = row
            .map((cell, i) => {
              const align = token.align[i] ? ` style="text-align:${token.align[i]}"` : "";
              return `<td${align}>${this.parser.parseInline(cell.tokens)}</td>`;
            })
            .join("");
          return `<tr>${cells}</tr>`;
        })
        .join("");

      return `
        <div class="md-table-wrap">
          <table class="md-table">
            <thead><tr>${headCells}</tr></thead>
            <tbody>${bodyRows}</tbody>
          </table>
        </div>
      `;
    },

    link({ href, title, tokens }: Tokens.Link) {
      const label = this.parser.parseInline(tokens);
      const safeTitle = title ? ` title="${escHtml(title)}"` : "";
      const fileUri = normalizeFileUri(href);
      if (fileUri) {
        const displayTitle = title || decodeURIComponent(fileUri.replace(/^file:\/\/\/?/, ""));
        return `<a href="#" class="md-file-link" data-open-file="${escHtml(fileUri)}" title="${escHtml(displayTitle)}"><span class="md-file-ico">${icon("file-code", 13)}</span><span class="md-file-name">${label}</span><span class="md-file-ext">${icon("arrow-up-right", 13)}</span></a>`;
      }
      if (isHttpUrl(href)) {
        return `<a href="${escHtml(href)}" class="md-ext-link" data-open-url="${escHtml(href)}"${safeTitle}>${label}</a>`;
      }
      return `<span class="md-broken-link" title="${escHtml(href)}">${label}</span>`;
    },

    checkbox({ checked }: Tokens.Checkbox) {
      return `<input type="checkbox" class="md-check" ${checked ? "checked" : ""} disabled /> `;
    },
  },
});

export function renderRichMarkdown(md: string): string {
  const src = String(md || "");
  if (!src.trim()) return "";
  try {
    return markedInstance.parse(src) as string;
  } catch {
    return `<p>${escHtml(src).replace(/\n/g, "<br/>")}</p>`;
  }
}
