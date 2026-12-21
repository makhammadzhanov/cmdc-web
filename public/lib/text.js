// Pure text helpers shared by the web UI and unit tests.

export const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// Terminals emit ANSI color/control sequences; the UI renders text, not a terminal.
// PowerShell on Windows dumps stderr as CLIXML with _xHHHH_ escapes, which is
// unreadable as-is; keep just the human-readable lines.
export function stripAnsi(s) {
  let t = String(s ?? '');
  if (t.includes('#< CLIXML')) {
    t = t.replace(/#< CLIXML\s*([\s\S]*)$/, (m, xml) => {
      const lines = [];
      xml.replace(/<S\b[^>]*>([\s\S]*?)<\/S>/g, (x, body) => {
        let b = body;
        b = b.replace(/_x([0-9A-Fa-f]{4})_/g, (y, h) => String.fromCharCode(parseInt(h, 16)));
        b = b.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
        lines.push(stripAnsi(b));
        return '';
      });
      if (!lines.length) return '';
      return lines.join('').replace(/\n{2,}/g, '\n').replace(/#< \/?CLIXML[^\n]*/g, '');
    });
  } else {
    t = t.replace(/_x([0-9A-Fa-f]{4})_/g, (y, h) => String.fromCharCode(parseInt(h, 16)));
  }
  return t
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\u001b[@-Z\\-_]/g, '')
    .replace(/\r\n?/g, '\n');
}

export function verCmp(a, b) {
  const pa = String(a).replace(/^v/, '').split('.').map(Number), pb = String(b).replace(/^v/, '').split('.').map(Number);
  for (let i = 0; i < 3; i++) { const x = pa[i] || 0, y = pb[i] || 0; if (x !== y) return x - y; }
  return 0;
}

export function messagePlainText(m) {
  if (!m) return '';
  if (m.role === 'user' || m.role === 'error') return String(m.text || '');
  const parts = [];
  for (const b of m.blocks || []) if (b.type === 'text' && (b.text || '').trim()) parts.push(b.text);
  return parts.join('\n\n').trim();
}

export function messageQuoteText(m) {
  if (!m) return '';
  if (m.role === 'user' || m.role === 'error') return String(m.text || '');
  let text = '';
  for (const b of m.blocks || []) if (b.type === 'text') text += (text ? '\n' : '') + (b.text || '');
  return text;
}

export function quoteExcerpt(raw) {
  const clean = String(raw || '').replace(/\r/g, '').split('\n').map((l) => l.replace(/\s+$/, '')).filter((l) => l.trim()).join('\n');
  if (clean.length <= 280) return clean;
  const cut = clean.slice(0, 280);
  const nl = cut.lastIndexOf('\n');
  return (nl > 120 ? cut.slice(0, nl) : cut).trimEnd() + '…';
}
