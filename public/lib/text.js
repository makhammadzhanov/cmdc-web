// Pure text helpers shared by the web UI and unit tests.

export const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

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
