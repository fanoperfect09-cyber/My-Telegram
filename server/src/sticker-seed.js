// Paquet officiel d'autocollants SOCIAX (dessins simples créés pour SOCIAX, libres de droits).
// Idempotent : on peut le relancer sans créer de doublons.
const FACE = (inner, bg = '#FFCA3A') => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" width="256" height="256"><circle cx="128" cy="128" r="116" fill="${bg}" stroke="#E0A100" stroke-width="6"/>${inner}</svg>`;
const eyes = (y = 100, r = 14) => `<circle cx="90" cy="${y}" r="${r}" fill="#2B2118"/><circle cx="166" cy="${y}" r="${r}" fill="#2B2118"/>`;
const mouth = (d, w = 10) => `<path d="${d}" fill="none" stroke="#2B2118" stroke-width="${w}" stroke-linecap="round"/>`;
const STICKERS = [
  ['😀', 'Content', FACE(eyes() + mouth('M78 150 Q128 205 178 150'))],
  ['😂', 'Mort de rire', FACE(`<path d="M72 100 Q90 82 108 100" stroke="#2B2118" stroke-width="10" fill="none" stroke-linecap="round"/><path d="M148 100 Q166 82 184 100" stroke="#2B2118" stroke-width="10" fill="none" stroke-linecap="round"/><path d="M70 140 Q128 230 186 140 Z" fill="#7A1F1F"/><ellipse cx="62" cy="140" rx="8" ry="14" fill="#5BC0EB"/><ellipse cx="194" cy="140" rx="8" ry="14" fill="#5BC0EB"/>`)],
  ['😍', 'Amoureux', FACE(`<path d="M90 118 C60 92 66 70 90 78 C114 70 120 92 90 118Z" fill="#E63946"/><path d="M166 118 C136 92 142 70 166 78 C190 70 196 92 166 118Z" fill="#E63946"/>` + mouth('M78 154 Q128 205 178 154'))],
  ['😎', 'Cool', FACE(`<rect x="58" y="86" width="64" height="40" rx="12" fill="#1D3557"/><rect x="134" y="86" width="64" height="40" rx="12" fill="#1D3557"/><rect x="118" y="98" width="20" height="8" fill="#1D3557"/>` + mouth('M84 158 Q128 190 172 158'))],
  ['😢', 'Triste', FACE(eyes(104) + mouth('M84 176 Q128 140 172 176') + `<ellipse cx="82" cy="140" rx="9" ry="16" fill="#5BC0EB"/>`)],
  ['😡', 'Colère', FACE(`<path d="M64 84 L112 104" stroke="#2B2118" stroke-width="12" stroke-linecap="round"/><path d="M192 84 L144 104" stroke="#2B2118" stroke-width="12" stroke-linecap="round"/>` + eyes(122, 12) + mouth('M84 178 Q128 146 172 178'), '#FF7B54')],
  ['😮', 'Surpris', FACE(eyes(98, 14) + `<ellipse cx="128" cy="172" rx="22" ry="28" fill="#7A1F1F"/>`)],
  ['😉', 'Clin d\'œil', FACE(`<circle cx="90" cy="100" r="14" fill="#2B2118"/><path d="M146 102 Q166 86 186 102" stroke="#2B2118" stroke-width="10" fill="none" stroke-linecap="round"/>` + mouth('M78 150 Q128 200 178 150'))],
  ['😴', 'Dodo', FACE(`<path d="M72 104 Q90 116 108 104" stroke="#2B2118" stroke-width="10" fill="none" stroke-linecap="round"/><path d="M148 104 Q166 116 184 104" stroke="#2B2118" stroke-width="10" fill="none" stroke-linecap="round"/><circle cx="128" cy="170" r="14" fill="#7A1F1F"/><text x="176" y="70" font-size="40" font-family="Arial" font-weight="bold" fill="#457B9D">Z</text><text x="204" y="44" font-size="28" font-family="Arial" font-weight="bold" fill="#457B9D">z</text>`)],
  ['❤️', 'Cœur', `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" width="256" height="256"><path d="M128 220 C20 140 36 50 100 50 C118 50 128 62 128 62 C128 62 138 50 156 50 C220 50 236 140 128 220Z" fill="#E63946" stroke="#9D0208" stroke-width="8"/><path d="M82 80 Q60 90 62 118" fill="none" stroke="#fff" stroke-opacity=".6" stroke-width="10" stroke-linecap="round"/></svg>`],
  ['👍', 'Super', `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" width="256" height="256"><circle cx="128" cy="128" r="116" fill="#2563EB"/><path d="M92 120 L92 196 L62 196 L62 120Z M104 196 L104 118 L130 70 C148 70 152 86 146 104 L190 104 C204 104 208 118 200 130 C206 140 202 152 194 156 C198 168 190 178 182 180 C184 192 176 196 168 196Z" fill="#fff"/></svg>`],
  ['🔥', 'Feu', `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" width="256" height="256"><path d="M128 20 C140 70 200 90 200 160 C200 208 164 236 128 236 C92 236 56 208 56 160 C56 120 84 108 90 70 C110 88 112 104 112 104 C124 84 132 56 128 20Z" fill="#FF7B00"/><path d="M128 120 C136 150 170 160 170 190 C170 214 150 228 128 228 C106 228 86 214 86 190 C86 166 118 150 128 120Z" fill="#FFD60A"/></svg>`],
  ['⭐', 'Étoile', `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" width="256" height="256"><path d="M128 18 L158 94 L240 100 L176 152 L198 232 L128 188 L58 232 L80 152 L16 100 L98 94Z" fill="#FFCA3A" stroke="#E0A100" stroke-width="8" stroke-linejoin="round"/></svg>`],
];

export async function seedOfficialStickers(pool, storeMedia) {
  const ex = await pool.query(`SELECT id FROM sticker_sets WHERE short_name = 'sociax_faces'`);
  if (ex.rowCount) return { created: false, id: ex.rows[0].id };
  const set = await pool.query(`INSERT INTO sticker_sets (short_name, title, is_official, format) VALUES ('sociax_faces', 'SOCIAX', true, 'static') RETURNING id`);
  let pos = 0;
  for (const [emoji, name, svg] of STICKERS) {
    const media = await storeMedia({ uploaderId: null, kind: 'sticker', mime: 'image/svg+xml', body: Buffer.from(svg), name: `${name}.svg`, width: 256, height: 256 });
    await pool.query('INSERT INTO stickers (set_id, media_id, emoji, position) VALUES ($1,$2,$3,$4)', [set.rows[0].id, media, emoji, pos++]);
  }
  return { created: true, id: set.rows[0].id, count: STICKERS.length };
}
