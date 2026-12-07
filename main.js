/* Atlas Combat Companion
 * An Obsidian plugin that works ALONGSIDE Atlas VTT without changing its code:
 * it listens to the rolls in Atlas' dice log, lets you click a target, compares
 * against its AC, rolls damage with Atlas' own animated dice and updates HP with
 * the same store actions Atlas uses. Area spells use Atlas' measure templates.
 *
 * IMPORTANT: Atlas has no public API for this. The plugin reads Atlas' internal
 * view store, so an Atlas update can break it. Disabling the plugin leaves Atlas untouched.
 */
'use strict';
const obsidian = require('obsidian');
const { Plugin, Notice, ItemView, Modal, PluginSettingTab, Setting, TFile } = obsidian;

const OWN_ROLL = 'roll_acc_';

const DEFAULTS = {
  language: 'auto',        // auto | en | es
  autoAttack: true,
  autoHeal: true,
  critRule: 'double',      // double = roll twice the dice (PHB) · max = normal dice + extra dice at max
  removeTemplate: true,
  logToAtlas: true,
  atlasDice: true,         // roll damage with Atlas' animated dice
  diceDelay: 1200,         // ms between the dice and the HP change
  targetTimeout: 90,
  explode: true,
  tempHp: {},
};

// ───────────────────────── language ─────────────────────────
let LANG = 'en';
function detectLang(setting) {
  if (setting === 'en' || setting === 'es') return setting;
  let l = '';
  try { l = window.localStorage.getItem('language') || ''; } catch (e) {}
  if (!l) try { l = obsidian.moment?.locale?.() || ''; } catch (e) {}
  return /^es/i.test(l) ? 'es' : 'en';
}
/** L('english', 'español') */
const L = (en, es) => (LANG === 'es' ? es : en);

// ───────────────────────── helpers ─────────────────────────
const ABIL = [
  { en: 'strength', es: 'Fuerza', short: 'Str', ab: ['fue', 'str'] },
  { en: 'dexterity', es: 'Destreza', short: 'Dex', ab: ['des', 'dex'] },
  { en: 'constitution', es: 'Constitución', short: 'Con', ab: ['con'] },
  { en: 'intelligence', es: 'Inteligencia', short: 'Int', ab: ['int'] },
  { en: 'wisdom', es: 'Sabiduría', short: 'Wis', ab: ['sab', 'wis'] },
  { en: 'charisma', es: 'Carisma', short: 'Cha', ab: ['car', 'cha'] },
];
const abilName = (i) => (ABIL[i] ? L(ABIL[i].en[0].toUpperCase() + ABIL[i].en.slice(1), ABIL[i].es) : '');
const norm = (s) => String(s ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
const fixMinus = (s) => String(s ?? '').replace(/[−–]/g, '-');
const rnd = (n) => 1 + Math.floor(Math.random() * n);
const sgn = (n) => (n >= 0 ? '+' + n : String(n));
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

function abilityIndex(word) {
  const w = norm(word);
  return ABIL.findIndex((a) => norm(a.es) === w || a.en === w || a.ab.includes(w) || w.startsWith(norm(a.es).slice(0, 4)) || w.startsWith(a.en.slice(0, 4)));
}

/** "2d6 + 1d4 - 1" → {dice:[{n,s,sign}], mod} */
function parseFormula(str) {
  const f = fixMinus(str).replace(/\s+/g, '');
  const dice = []; let mod = 0; let ok = false;
  const re = /([+-]?)(\d*)d(\d+)|([+-]?)(\d+)/gi; let m;
  while ((m = re.exec(f))) {
    ok = true;
    if (m[3]) dice.push({ n: parseInt(m[2] || '1', 10), s: parseInt(m[3], 10), sign: m[1] === '-' ? -1 : 1 });
    else mod += (m[4] === '-' ? -1 : 1) * parseInt(m[5], 10);
  }
  return ok ? { dice, mod } : null;
}
function formulaText(p) {
  if (!p) return '';
  let t = p.dice.map((d, i) => (i === 0 ? (d.sign < 0 ? '-' : '') : d.sign < 0 ? ' - ' : ' + ') + d.n + 'd' + d.s).join('');
  if (p.mod) t += (t ? (p.mod < 0 ? ' - ' : ' + ') : '') + Math.abs(p.mod);
  return t || '0';
}
/** Roll a formula. crit: 'max' (extra dice at max) | 'double' (twice the dice) | null */
function rollFormula(p, crit = null, extraMod = 0) {
  const rolls = []; let sum = 0; let maxExtra = 0;
  for (const d of p.dice) {
    for (let i = 0; i < d.n; i++) { const v = rnd(d.s); rolls.push({ die: 'd' + d.s, value: v, max: d.s }); sum += d.sign * v; }
    if (crit === 'double') for (let i = 0; i < d.n; i++) { const v = rnd(d.s); rolls.push({ die: 'd' + d.s, value: v, max: d.s }); sum += d.sign * v; }
    if (crit === 'max') { maxExtra += d.sign * d.n * d.s; for (let i = 0; i < d.n; i++) rolls.push({ die: 'd' + d.s, value: d.s, max: d.s, extra: true }); }
  }
  const mod = p.mod + extraMod;
  const total = Math.max(0, sum + maxExtra + mod);
  return { rolls, sum, maxExtra, mod, total };
}
function rollText(r) {
  const normal = r.atlasValues ? r.atlasValues.join(', ') : r.rolls.filter((x) => !x.extra).map((x) => x.value).join(', ');
  let t = `[${normal}]`;
  if (r.maxExtra) t += ` + ${r.maxExtra} (${L('max', 'máx.')})`;
  if (r.mod) t += ` ${r.mod < 0 ? '−' : '+'} ${Math.abs(r.mod)}`;
  return t;
}

// ── damage types (Spanish and English statblocks) ──
const DAMAGE_TYPES = {
  acido: 'acid', contundente: 'bludgeoning', cortante: 'slashing', frio: 'cold', fuego: 'fire', fuerza: 'force',
  necrotico: 'necrotic', perforante: 'piercing', psiquico: 'psychic', radiante: 'radiant', relampago: 'lightning',
  rayo: 'lightning', electrico: 'lightning', trueno: 'thunder', veneno: 'poison',
  acid: 'acid', bludgeoning: 'bludgeoning', slashing: 'slashing', cold: 'cold', fire: 'fire', force: 'force',
  necrotic: 'necrotic', piercing: 'piercing', psychic: 'psychic', radiant: 'radiant', lightning: 'lightning', thunder: 'thunder', poison: 'poison',
};
const TYPE_ES = { acid: 'ácido', bludgeoning: 'contundente', slashing: 'cortante', cold: 'frío', fire: 'fuego', force: 'fuerza', necrotic: 'necrótico', piercing: 'perforante', psychic: 'psíquico', radiant: 'radiante', lightning: 'relámpago', thunder: 'trueno', poison: 'veneno' };
const typeLabel = (t) => (t ? L(t, TYPE_ES[t] ?? t) : '');
function damageTypeIn(text) {
  for (const w of norm(text).split(' ')) if (DAMAGE_TYPES[w]) return DAMAGE_TYPES[w];
  return null;
}
const DMG_START = /\bhit\s*:|impacto|da[ñn]o|damage/i;
const DMG_SPLIT = /\bm[aá]s\b|\bplus\b/i;
/** Damage parts of an action: [{f, type}] (e.g. "Hit: 7 (1d8 + 3) slashing damage plus 3 (1d6) fire damage"). */
function damagePartsFromDesc(desc) {
  const d = fixMinus(desc);
  const i = d.search(DMG_START);
  if (i < 0) return [];
  const part = d.slice(i).split(/\.\s/)[0];
  const out = [];
  for (const p of part.split(DMG_SPLIT)) {
    const m = p.match(/\d+d\d+(?:\s*[+-]\s*\d+d\d+)*(?:\s*[+-]\s*\d+(?!d))?/i);
    if (!m) continue;
    const after = p.slice(p.indexOf(m[0]) + m[0].length).split(/[,;]/)[0].replace(/^\s*\)/, '');
    out.push({ f: parseFormula(m[0]), type: damageTypeIn(after) ?? damageTypeIn(p) });
  }
  return out;
}
function typeList(v) {
  if (!v) return [];
  const s = Array.isArray(v) ? v.join(', ') : String(v);
  return [...new Set(norm(s).split(' ').map((w) => DAMAGE_TYPES[w]).filter(Boolean))];
}
/** How a damage type affects a statblock → {mult, note} */
function damageMultiplier(fm, type) {
  if (!fm || !type) return { mult: 1, note: '' };
  if (typeList(fm.damage_immunities).includes(type)) return { mult: 0, note: L(`immune to ${type}`, `inmune a ${typeLabel(type)}`) };
  const res = typeList(fm.damage_resistances).includes(type);
  const vul = typeList(fm.damage_vulnerabilities).includes(type);
  if (res && vul) return { mult: 1, note: '' };
  if (res) return { mult: 0.5, note: L(`resists ${type}`, `resiste ${typeLabel(type)}`) };
  if (vul) return { mult: 2, note: L(`vulnerable to ${type}`, `vulnerable a ${typeLabel(type)}`) };
  return { mult: 1, note: '' };
}
function applyMult(amount, m) { return m.mult === 0.5 ? Math.floor(amount / 2) : amount * m.mult; }

const HEAL_VERB = /(recupera|cura|sana|restablece|recobra|regenera|regains?|heals?|restores?)/i;
const HP_WORD = /(\bPG\b|puntos de golpe|\bHP\b|hit points)/i;
function healFromText(text) {
  const t = fixMinus(text);
  for (const s of t.split(/(?<=[.;])\s+|\s\/\s/)) {
    if (!HEAL_VERB.test(s) || !HP_WORD.test(s)) continue;
    const m = s.match(/\d+d\d+(?:\s*[+-]\s*\d+(?!d))?/i);
    if (m) return parseFormula(m[0]);
  }
  return null;
}
function isSelfHeal(desc) {
  return !/(una criatura|un aliado|objetivo|tocas|toca a|que veas|a otra|a quien|a creature|an ally|target|you touch|you can see|another)/i.test(desc);
}
const isAttack = (text) => /ataque|attack/i.test(text);

// ───────────────────────── statblocks ─────────────────────────
const ABILITY_LISTS = ['actions', 'bonus_actions', 'reactions', 'traits', 'legendary_actions', 'mythic_actions', 'lair_actions', 'spells'];

function fmOf(app, path) {
  if (!path) return null;
  const f = app.vault.getAbstractFileByPath(path);
  if (!(f instanceof TFile)) return null;
  return app.metadataCache.getFileCache(f)?.frontmatter ?? null;
}
function findAbility(fm, name) {
  if (!fm || !name) return null;
  const n = norm(name);
  for (const k of ABILITY_LISTS) {
    const arr = fm[k];
    if (!Array.isArray(arr)) continue;
    for (const a of arr) if (a && typeof a === 'object' && norm(a.name) === n) return a;
  }
  for (const k of ABILITY_LISTS) {
    const arr = fm[k];
    if (!Array.isArray(arr)) continue;
    for (const a of arr) if (a && typeof a === 'object' && a.name && (norm(a.name).startsWith(n) || n.startsWith(norm(a.name)))) return a;
  }
  return null;
}
function acOf(fm) {
  const v = parseInt(String(fm?.ac ?? fm?.armor_class ?? ''), 10);
  return Number.isFinite(v) ? v : null;
}
function saveBonus(fm, idx) {
  if (!fm || idx < 0) return 0;
  const a = ABIL[idx];
  const look = (obj) => {
    for (const [k, v] of Object.entries(obj)) {
      const kk = norm(k);
      if (kk === a.en || kk === norm(a.es) || a.ab.includes(kk)) { const n = parseInt(fixMinus(v), 10); if (Number.isFinite(n)) return n; }
    }
    return null;
  };
  let r = null;
  if (Array.isArray(fm.saves)) for (const o of fm.saves) { if (o && typeof o === 'object') { const x = look(o); if (x !== null) r = x; } }
  else if (fm.saves && typeof fm.saves === 'object') r = look(fm.saves);
  if (r === null) {
    const st = Array.isArray(fm.stats) ? Number(fm.stats[idx]) : NaN;
    r = Number.isFinite(st) ? Math.floor((st - 10) / 2) : 0;
  }
  return r;
}

/** Reads an area of effect from an action's description (Spanish or English). */
function aoeFromAbility(a) {
  const desc = fixMinus(a?.desc ?? '');
  if (!/salvaci|saving throw|\bsave\b/i.test(desc)) return null;
  let shape = null, size = null, m;
  if ((m = desc.match(/(\d+)\s*pies de radio/i)) || (m = desc.match(/(\d+)[- ]f(?:oo|ee)t[- ]radius/i))) { shape = 'circle'; size = +m[1]; }
  else if ((m = desc.match(/cono de (\d+)\s*pies/i)) || (m = desc.match(/(\d+)[- ]f(?:oo|ee)t cone/i))) { shape = 'cone'; size = +m[1]; }
  else if ((m = desc.match(/(?:cubo|cuadrado) de (\d+)\s*pies/i)) || (m = desc.match(/(\d+)[- ]f(?:oo|ee)t (?:cube|square)/i))) { shape = 'square'; size = +m[1]; }
  else if ((m = desc.match(/l[ií]nea de (\d+)\s*pies/i)) || (m = desc.match(/(\d+)[- ]f(?:oo|ee)t[- ](?:long )?line/i))) { shape = 'line'; size = +m[1]; }
  else if ((m = desc.match(/a (\d+)\s*pies (?:de ti|de él|de ella|alrededor)/i)) || (m = desc.match(/within (\d+) f(?:oo|ee)t of (?:you|it|him|her)/i))) { shape = 'circle'; size = +m[1]; }
  if (!shape) return null;
  let save = -1, dc = null, sv;
  if ((sv = desc.match(/salvaci[oó]n de (\w+)[^.]*?CD (\d+)/i))) { save = abilityIndex(sv[1]); dc = +sv[2]; }
  else if ((sv = desc.match(/CD (\d+)[^.]*?salvaci[oó]n de (\w+)/i))) { dc = +sv[1]; save = abilityIndex(sv[2]); }
  else if ((sv = desc.match(/DC (\d+) (\w+) saving throw/i))) { dc = +sv[1]; save = abilityIndex(sv[2]); }
  else if ((sv = desc.match(/(\w+) Saving Throw:\s*DC (\d+)/i))) { save = abilityIndex(sv[1]); dc = +sv[2]; }
  const dm = desc.match(/\d+d\d+(?:\s*[+-]\s*\d+(?!d))?/);
  const eff = desc.match(/(Incapacitad\w|Derribad\w|Asustad\w|Hechizad\w|Envenenad\w|Cegad\w|Aturdid\w|Inconsciente|Paralizad\w|Apresad\w|Incapacitated|Prone|Frightened|Charmed|Poisoned|Blinded|Stunned|Unconscious|Paralyzed|Restrained)/);
  return { name: a.name, shape, size, save, dc, damage: dm ? dm[0] : '', type: dm ? (damageTypeIn(desc.slice(desc.indexOf(dm[0]))) ?? '') : '', half: /mitad|half as much/i.test(desc), effect: eff ? eff[1] : '' };
}

// ───────────────────────── the plugin ─────────────────────────
module.exports = class AtlasCombatCompanion extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULTS, await this.loadData());
    if (this.settings.critRule === 'casa') this.settings.critRule = 'max';
    if (this.settings.critRule === 'doble') this.settings.critRule = 'double';
    LANG = detectLang(this.settings.language);
    this.views = new Map();      // Atlas view → {unsub, overlay, seen}
    this.pending = null;          // action waiting for a click on the map
    this.cards = [];

    this.addSettingTab(new AccSettings(this.app, this));
    this.addCommand({ id: 'area-of-effect', name: L('Area of effect (spell with a save)…', 'Área de efecto (conjuro con salvación)…'), callback: () => this.openAoE() });
    this.addCommand({ id: 'cancel', name: L('Cancel pending action', 'Cancelar acción pendiente'), callback: () => this.cancelPending(L('Cancelled.', 'Cancelado.')) });
    this.addCommand({ id: 'damage-heal', name: L('Damage or heal the selected tokens…', 'Dañar o curar los tokens seleccionados…'), callback: () => this.openAdjust() });

    this.app.workspace.onLayoutReady(() => this.scanViews());
    this.registerEvent(this.app.workspace.on('layout-change', () => this.scanViews()));
    this.registerEvent(this.app.workspace.on('active-leaf-change', () => this.scanViews()));
    this.registerInterval(window.setInterval(() => this.scanViews(), 3000));
    const loop = () => { if (this.unloaded) return; try { this.drawTempBars(); } catch (e) {} this.barRaf = requestAnimationFrame(loop); };
    this.barRaf = requestAnimationFrame(loop);
    this.registerDomEvent(document, 'keydown', (e) => { if (e.key === 'Escape' && this.pending) this.cancelPending(L('Cancelled.', 'Cancelado.')); });

    // "Cast on the map" buttons next to area spells in Atlas' statblock view (DOM only, removed on unload).
    this.sbTimer = null;
    this.sbObserver = new MutationObserver((muts) => {
      const ours = (n) => n.nodeType === 1 && n.classList?.contains('acc-sb');
      if (muts.every((m) => [...m.addedNodes, ...m.removedNodes].every(ours))) return;
      this.scheduleSheet();
    });
    this.app.workspace.onLayoutReady(() => { this.sbObserver.observe(document.body, { childList: true, subtree: true }); this.scheduleSheet(); });
    this.registerEvent(this.app.metadataCache.on('changed', () => this.scheduleSheet()));
  }

  onunload() {
    this.sbObserver?.disconnect();
    if (this.sbTimer) clearTimeout(this.sbTimer);
    document.querySelectorAll('.acc-sb').forEach((n) => n.remove());
    this.cancelPending(null);
    this.unloaded = true; if (this.barRaf) cancelAnimationFrame(this.barRaf);
    for (const [, rec] of this.views) { try { rec.unsub(); } catch (e) {} rec.overlay?.remove(); rec.bars?.remove(); }
    this.views.clear();
  }

  async saveSettings() { await this.saveData(this.settings); }

  // ───── Atlas views ─────
  atlasViews() {
    const out = [];
    this.app.workspace.iterateAllLeaves((l) => {
      const v = l.view;
      if (v?.getViewType?.() === 'atlas-vtt' && typeof v.store?.getState === 'function' && typeof v.store?.subscribe === 'function') {
        const st = v.store.getState();
        if (!st.isPlayerView) out.push(v);
      }
    });
    return out;
  }
  activeAtlasView() {
    const a = this.app.workspace.getActiveViewOfType(ItemView);
    if (a && this.views.has(a)) return a;
    const vs = this.atlasViews();
    return vs.find((v) => v.leaf === this.app.workspace.getMostRecentLeaf?.()) ?? vs[0] ?? null;
  }
  scanViews() {
    const live = new Set(this.atlasViews());
    for (const [v, rec] of this.views) if (!live.has(v)) { try { rec.unsub(); } catch (e) {} rec.overlay?.remove(); rec.bars?.remove(); this.views.delete(v); }
    for (const v of live) if (!this.views.has(v)) this.attach(v);
    for (const [v, rec] of this.views) if (rec.overlay && !rec.overlay.isConnected) { v.containerEl.appendChild(rec.overlay); }
  }
  attach(view) {
    const seen = new Set((view.store.getState().diceLog ?? []).map((d) => d.id));
    const overlay = this.buildOverlay(view);
    const unsub = view.store.subscribe((st, prev) => {
      try {
        if (st.diceLog !== prev.diceLog) {
          for (const d of [...(st.diceLog ?? [])].reverse()) {
            if (seen.has(d.id)) continue;
            seen.add(d.id);
            this.onRoll(view, d);
          }
        }
        if (this.pending && this.pending.view === view) {
          if (st.selectedIds !== prev.selectedIds) this.onSelection(view, st.selectedIds);
          if (this.pending?.kind === 'aoe-place' && st.objects?.measures !== prev.objects?.measures) this.onMeasures(view, st.objects?.measures ?? {});
        }
      } catch (e) { console.error('[Atlas Combat Companion]', e); }
    });
    this.views.set(view, { unsub, overlay, seen });
    setTimeout(() => { try { this.renderOverlays(); } catch (e) {} }, 0);
  }

  // ───── overlay on the map ─────
  buildOverlay(view) {
    const el = document.createElement('div');
    el.className = 'acc-overlay';
    const bar = el.createDiv({ cls: 'acc-bar' });
    const b1 = bar.createEl('button', { text: L('🔥 Area', '🔥 Área de efecto'), attr: { title: L('Area of effect with a save (uses the selected token\'s statblock)', 'Área de efecto con salvación (conjuros de la ficha del token seleccionado)') } });
    b1.onclick = () => this.openAoE(view);
    const b2 = bar.createEl('button', { text: L('± HP', '± PG'), attr: { title: L('Damage or heal the selected tokens', 'Dañar o curar los tokens seleccionados') } });
    b2.onclick = () => this.openAdjust(view);
    const b3 = bar.createEl('button', { text: '🗑', attr: { title: L('Clear messages', 'Limpiar mensajes') } });
    b3.onclick = () => { this.cards = []; this.renderOverlays(); };
    el.createDiv({ cls: 'acc-status' });
    el.createDiv({ cls: 'acc-cards' });
    view.containerEl.appendChild(el);
    return el;
  }
  renderOverlays() {
    for (const [v, rec] of this.views) {
      const st = rec.overlay.querySelector('.acc-status');
      st.empty();
      if (this.pending && this.pending.view === v) {
        st.addClass('is-active');
        st.createDiv({ text: this.pending.message });
        if (this.pending.extraEl) st.appendChild(this.pending.extraEl);
        const c = st.createEl('button', { text: L('Cancel (Esc)', 'Cancelar (Esc)') });
        c.onclick = () => this.cancelPending(L('Cancelled.', 'Cancelado.'));
      } else st.removeClass('is-active');
      let tl = rec.overlay.querySelector('.acc-temp');
      if (!tl) { tl = document.createElement('div'); tl.className = 'acc-temp'; rec.overlay.insertBefore(tl, rec.overlay.querySelector('.acc-cards')); }
      tl.empty();
      const toks = v.store.getState().objects?.tokens ?? {};
      const temps = Object.values(toks).map((t) => [t, this.getTemp(v, t.id)]).filter(([, n]) => n > 0);
      if (temps.length) tl.setText(L('🛡 Temp HP: ', '🛡 PG temporales: ') + temps.map(([t, n]) => `${t.name} ${n}`).join(' · '));
      const cards = rec.overlay.querySelector('.acc-cards');
      cards.empty();
      for (const c of this.cards.slice(0, 4)) {
        const d = cards.createDiv({ cls: 'acc-card ' + (c.cls ?? '') });
        d.innerHTML = c.html;
        const x = d.createEl('span', { cls: 'acc-x', text: '×' });
        x.onclick = () => { this.cards = this.cards.filter((k) => k !== c); this.renderOverlays(); };
      }
    }
  }
  addCard(html, cls) {
    this.cards.unshift({ html, cls });
    this.cards = this.cards.slice(0, 8);
    this.renderOverlays();
  }
  setPending(p) {
    this.cancelPending(null);
    this.pending = p;
    if (p.kind !== 'aoe-place' && p.kind !== 'aoe-confirm') p.view.store.getState().clearSelection?.();
    p.timer = window.setTimeout(() => { if (this.pending === p) this.cancelPending(L('Time is up to pick a target.', 'Se acabó el tiempo para elegir objetivo.')); }, this.settings.targetTimeout * 1000);
    this.renderOverlays();
  }
  cancelPending(msg) {
    const p = this.pending;
    if (!p) return;
    window.clearTimeout(p.timer);
    this.pending = null;
    try { p.onCancel?.(); } catch (e) {}
    if (msg) new Notice('Atlas Combat Companion: ' + msg);
    this.renderOverlays();
  }

  // ───── Atlas rolls ─────
  tokenFor(view, src) {
    const toks = view.store.getState().objects?.tokens ?? {};
    if (src?.tokenId && toks[src.tokenId]) return toks[src.tokenId];
    if (src?.statblockPath) {
      const same = Object.values(toks).filter((t) => t.statblockPath === src.statblockPath);
      const sel = view.store.getState().selectedIds ?? [];
      return same.find((t) => sel.includes(t.id)) ?? (same.length === 1 ? same[0] : null);
    }
    return null;
  }
  onRoll(view, d) {
    if (String(d.id).startsWith(OWN_ROLL) || this.rollingOwn || d.source?.acc) return;
    const src = d.source;
    if (!src || src.type !== 'statblock' || !src.statblockPath) return;
    if (norm(src.abilityName) === 'hp') return; // Atlas rolling a token's HP
    const fm = fmOf(this.app, src.statblockPath);
    const ab = findAbility(fm, src.abilityName);
    const desc = String(ab?.desc ?? '');
    const hasD20 = (d.rolls ?? []).some((r) => r.die === 'd20' || r.max === 20);

    // Waiting for Atlas' damage roll of an attack whose damage we couldn't read
    if (!hasD20 && this.pending?.kind === 'await-damage' && this.pending.view === view && norm(this.pending.abilityName) === norm(src.abilityName)) {
      const p = this.pending; this.cancelPending(null);
      this.applyDamageRoll(view, p, d.total, `${d.formula} = ${d.total} ${L('(Atlas roll)', '(tirada de Atlas)')}`);
      return;
    }

    if (hasD20 && this.settings.autoAttack && isAttack(desc + ' ' + (src.abilityName ?? ''))) {
      const nat = this.naturalD20(d);
      const attacker = this.tokenFor(view, src);
      const total = d.total;
      const name = attacker?.name ?? src.tokenName ?? L('Attacker', 'Atacante');
      const parts = damagePartsFromDesc(desc);
      this.setPending({
        kind: 'attack', view, src, attacker, nat, total, dmg: parts.length ? parts : null, abilityName: src.abilityName, minOne: /m[ií]nimo 1|minimum of 1/i.test(desc),
        message: `🎯 ${name} · ${src.abilityName}: ${total}${nat === 20 ? L(' · natural 20!', ' · ¡20 natural!') : nat === 1 ? L(' · natural 1', ' · 1 natural') : ''}. ${L('Click the target on the map.', 'Clica el objetivo en el mapa.')}`,
      });
      return;
    }

    if (!hasD20 && this.settings.autoHeal) {
      const heal = healFromText(desc);
      if (heal || (HEAL_VERB.test(desc) && HP_WORD.test(desc))) {
        const me = this.tokenFor(view, src);
        if (isSelfHeal(desc) && me) { this.applyHeal(view, me, d.total, `${src.abilityName}: ${d.formula} = ${d.total}`); return; }
        this.setPending({ kind: 'heal', view, amount: d.total, label: `${src.abilityName}: ${d.formula} = ${d.total}`,
          message: `💚 ${src.abilityName}: ${L(`heals ${d.total} HP. Click who gets it.`, `cura ${d.total} PG. Clica a quién cura.`)}` });
      }
    }
  }
  naturalD20(d) {
    const d20 = (d.rolls ?? []).filter((r) => (r.die === 'd20' || r.max === 20) && !r.dropped);
    if (d20.length === 1) return d20[0].value;
    const guess = d.total - (Number(d.modifiers) || 0);
    if (d20.some((r) => r.value === guess)) return guess;
    return d20.length ? d20[0].value : null;
  }
  onSelection(view, ids) {
    const p = this.pending;
    if (!p || !ids || ids.length !== 1) return;
    const tok = view.store.getState().objects?.tokens?.[ids[0]];
    if (!tok) return;
    if (p.kind === 'attack') {
      if (p.attacker && tok.id === p.attacker.id) return; // clicked the attacker itself
      window.clearTimeout(p.timer); this.pending = null;
      this.resolveAttack(view, p, tok);
      this.renderOverlays();
    } else if (p.kind === 'heal') {
      window.clearTimeout(p.timer); this.pending = null;
      this.applyHeal(view, tok, p.amount, p.label);
      this.renderOverlays();
    }
  }

  // ───── attack ─────
  resolveAttack(view, p, target) {
    const tfm = fmOf(this.app, target.statblockPath);
    const ac = acOf(tfm);
    const who = `${esc(p.attacker?.name ?? p.src.tokenName ?? L('Attacker', 'Atacante'))} → ${esc(target.name)}`;
    if (ac === null) {
      this.addCard(`<b>${who}</b><br>${p.total} ${L('vs unknown AC (the token has no statblock with <code>ac</code>). Your call.', 'contra CA desconocida (el token no tiene ficha con <code>ac</code>). Decide tú.')}`, 'is-warn');
      return;
    }
    const crit = p.nat === 20;
    const hit = crit || (p.nat !== 1 && p.total >= ac);
    if (!hit) {
      this.addCard(`<b>${who}</b><br>${p.total} ${L('vs AC', 'contra CA')} ${ac}: <b>${L('miss', 'falla')}</b>${p.nat === 1 ? L(' (natural 1)', ' (1 natural)') : ''}.`, 'is-miss');
      this.logRoll(view, { formula: `${L('Attack', 'Ataque')} ${p.total} vs ${L('AC', 'CA')} ${ac}`, total: p.total, rolls: [], label: `${p.abilityName}: ${L('misses', 'falla contra')} ${target.name}`, src: p.src });
      return;
    }
    if (!p.dmg) {
      this.setPending({ kind: 'await-damage', view, target, crit, abilityName: p.abilityName, src: p.src, attacker: p.attacker,
        message: `✔ ${p.attacker?.name ?? ''} ${L('hits', 'acierta a')} ${target.name} (${p.total} vs ${L('AC', 'CA')} ${ac})${crit ? L(' · CRITICAL!', ' · ¡CRÍTICO!') : ''}. ${L(`I can't read the damage of "${p.abilityName}": roll it in Atlas and I'll apply it.`, `No sé leer el daño de «${p.abilityName}»: tíralo en Atlas y lo aplico.`)}` });
      return;
    }
    const critMode = crit ? (this.settings.critRule === 'max' ? 'max' : 'double') : null;
    let total = 0; const bits = []; const allRolls = []; let usedAtlas = false;
    p.dmg.forEach((part, i) => {
      let r = null;
      // With Atlas' dice: "max" crit = normal dice + (extra dice at max) as a flat number
      const f2 = { dice: critMode === 'double' ? part.f.dice.map((d) => ({ ...d, n: d.n * 2 })) : part.f.dice, mod: part.f.mod };
      const maxExtra = critMode === 'max' ? part.f.dice.reduce((s, d) => s + d.sign * d.n * d.s, 0) : 0;
      const f3 = { dice: f2.dice, mod: f2.mod + maxExtra };
      const label = `${p.abilityName} · ${L('damage', 'daño')}${part.type ? ' ' + typeLabel(part.type) : ''}${crit ? L(' (crit)', ' (crítico)') : ''} → ${target.name}`;
      const a = this.atlasRoll(view, formulaText(f3).replace(/\s+/g, ''), p.src, label);
      if (a) {
        usedAtlas = true;
        r = { rolls: [], total: Math.max(0, a.total), maxExtra, mod: f2.mod, sum: a.total - f3.mod, atlasValues: a.values };
      } else r = rollFormula(part.f, critMode);
      if (i === 0 && p.minOne && r.total < 1) r.total = 1;
      const m = damageMultiplier(tfm, part.type);
      const got = applyMult(r.total, m);
      total += got; allRolls.push(...r.rolls);
      bits.push(`${formulaText(part.f)} ${typeLabel(part.type)}: ${rollText(r)} = ${r.total}${m.note ? ` → <b>${got}</b> (${m.note})` : ''}`);
    });
    const critTxt = crit ? (critMode === 'max' ? L('(crit: extra dice at max) ', '(crítico: dados extra al máximo) ') : L('(crit: double dice) ', '(crítico: dados dobles) ')) : '';
    const detail = critTxt + bits.join(' + ') + (p.dmg.length > 1 || bits.some((b) => b.includes('→')) ? ` = <b>${total}</b>` : '');
    if (!usedAtlas) this.logRoll(view, { formula: (crit ? L('CRIT ', 'CRÍTICO ') : '') + p.dmg.map((x) => formulaText(x.f)).join(' + '), total, rolls: allRolls, label: `${p.abilityName} → ${target.name}`, src: p.src });
    const go = () => this.applyDamageRoll(view, { target, crit, attacker: p.attacker, abilityName: p.abilityName, header: `${p.total} vs ${L('AC', 'CA')} ${ac}` }, total, detail);
    if (usedAtlas) setTimeout(go, this.settings.diceDelay ?? 1200); else go();
  }
  applyDamageRoll(view, p, amount, detail) {
    const res = this.changeHP(view, p.target.id, -amount);
    const who = `${esc(p.attacker?.name ?? '')} → ${esc(p.target.name)}`;
    this.addCard(`<b>${who}</b>${p.header ? ' · ' + p.header : ''}<br>${p.crit ? L('<b>CRITICAL!</b> ', '<b>¡CRÍTICO!</b> ') : L('✔ Hit. ', '✔ Impacta. ')}${L('Damage', 'Daño')} ${detail}<br>${res}`, p.crit ? 'is-crit' : 'is-hit');
  }

  // ───── HP ─────
  hpOf(tok) {
    const hp = tok?.resources?.hp ?? tok?.hp;
    if (!hp) return null;
    return { current: Number(hp.current) || 0, max: Number(hp.max) || 0 };
  }
  changeHP(view, tokenId, delta) {
    const st = view.store.getState();
    const tok = st.objects?.tokens?.[tokenId];
    if (!tok) return L('Token not found.', 'Token no encontrado.');
    let hp = this.hpOf(tok);
    if (!hp) {
      const fm = fmOf(this.app, tok.statblockPath);
      const mx = parseInt(String(fm?.hp ?? ''), 10);
      if (!Number.isFinite(mx)) return `${esc(tok.name)} ${L('has no HP bar: apply it by hand', 'no tiene barra de PG: aplícalo a mano')} (${delta > 0 ? '+' : ''}${delta}).`;
      hp = { current: mx, max: mx };
    }
    let absorbed = 0;
    if (delta < 0) {
      const tmp = this.getTemp(view, tokenId);
      if (tmp > 0) { absorbed = Math.min(tmp, -delta); this.setTemp(view, tokenId, tmp - absorbed); delta += absorbed; }
    }
    const before = hp.current;
    let after = before + delta;
    if (delta > 0 && hp.max) after = Math.min(hp.max, after);
    after = Math.max(0, after);
    st.updateToken(tokenId, { resources: { ...(tok.resources ?? {}), hp: { ...hp, current: after } } });
    const tag = after === 0 ? L(' · <b>down</b>', ' · <b>derribado</b>') : '';
    const tmpTxt = absorbed ? L(` · ${absorbed} to temp HP (${this.getTemp(view, tokenId)} left)`, ` · ${absorbed} a PG temp. (quedan ${this.getTemp(view, tokenId)})`) : '';
    return `${esc(tok.name)}: ${L('HP', 'PG')} ${before} → <b>${after}</b>/${hp.max}${tmpTxt}${tag}`;
  }
  // Temp HP: shared across maps for tokens linked to a statblock note, otherwise per token.
  tempKey(view, tokenId) {
    const tok = view.store.getState().objects?.tokens?.[tokenId];
    if (tok?.statblockPath && tok.kind !== 'prop' && this.isCharacter(tok.statblockPath)) return 'sb:' + tok.statblockPath;
    return (view.store.getState().mapPath ?? '') + '|' + tokenId;
  }
  isCharacter(path) {
    const fm = fmOf(this.app, path);
    return !!fm && /^(pc|pj|player|character)/i.test(String(fm['atlas-template'] ?? fm.type ?? ''));
  }
  getTemp(view, tokenId) { return Number(this.settings.tempHp?.[this.tempKey(view, tokenId)]) || 0; }
  setTemp(view, tokenId, n) {
    this.settings.tempHp = this.settings.tempHp ?? {};
    const k = this.tempKey(view, tokenId);
    if (n > 0) this.settings.tempHp[k] = n; else delete this.settings.tempHp[k];
    this.saveSettings();
    this.renderOverlays();
  }

  // ───── blue temp HP bar under each token ─────
  drawTempBars() {
    const any = Object.keys(this.settings.tempHp ?? {}).length > 0;
    for (const [v, rec] of this.views) {
      if (!any) { if (rec.bars) rec.bars.style.display = 'none'; continue; }
      const r = v.renderer; const vp = r?.getViewportInstance?.(); const cv = r?.getCanvasElement?.();
      if (!vp || !cv || !cv.isConnected) { if (rec.bars) rec.bars.style.display = 'none'; continue; }
      if (!rec.bars || !rec.bars.isConnected) { rec.bars = document.createElement('div'); rec.bars.className = 'acc-tempbars'; v.containerEl.appendChild(rec.bars); }
      rec.bars.style.display = '';
      const st = v.store.getState();
      const cell = st.grid?.size ?? 72;
      const scale = Math.abs(vp.scale?.x ?? 1);
      const cr = cv.getBoundingClientRect(), hr = v.containerEl.getBoundingClientRect();
      const seen = new Set();
      for (const t of Object.values(st.objects?.tokens ?? {})) {
        const n = this.getTemp(v, t.id);
        if (!(n > 0) || t.hidden) continue;
        seen.add(t.id);
        let b = rec.bars.querySelector(`[data-tok="${t.id}"]`);
        if (!b) { b = rec.bars.createDiv({ cls: 'acc-tempbar' }); b.dataset.tok = t.id; b.createDiv({ cls: 'acc-tempbar-fill' }); b.createSpan({ cls: 'acc-tempbar-n' }); }
        const g = vp.toGlobal({ x: t.x, y: t.y });
        const d = cell * (Number(t.size) || 1) * scale;
        const w = Math.max(24, d * 0.9);
        b.style.left = (cr.left - hr.left + g.x - w / 2) + 'px';
        b.style.top = (cr.top - hr.top + g.y + d / 2 + d * 0.3 + 6) + 'px';
        b.style.width = w + 'px';
        const max = Number(t.resources?.hp?.max) || 0;
        b.firstChild.style.width = (max ? Math.min(100, (n / max) * 100) : 100) + '%';
        const lab = String(n); if (b.lastChild.textContent !== lab) b.lastChild.textContent = lab;
        b.title = `${t.name}: ${n} ${L('temp HP', 'PG temporales')}`;
      }
      for (const b of [...rec.bars.children]) if (!seen.has(b.dataset.tok)) b.remove();
    }
  }

  // ───── "Cast on the map" button in Atlas' statblock ─────
  scheduleSheet() {
    if (this.sbTimer) return;
    this.sbTimer = setTimeout(() => { this.sbTimer = null; try { this.decorateSheets(); } catch (e) { console.error('[Atlas Combat Companion]', e); } }, 150);
  }
  sheetFile(sb) {
    const leafEl = sb.closest('.workspace-leaf');
    let file = null;
    if (leafEl) this.app.workspace.iterateAllLeaves((l) => { if (l.containerEl === leafEl && l.view?.file) file = l.view.file; });
    return file instanceof TFile ? file : null;
  }
  decorateSheets() {
    for (const sb of document.querySelectorAll('.atlas-statblock')) {
      if (sb.closest('.atlas-statblock-skeleton')) continue;
      const file = this.sheetFile(sb);
      const fm = file ? this.app.metadataCache.getFileCache(file)?.frontmatter : null;
      if (!fm) { sb.querySelectorAll('.acc-sb').forEach((n) => n.remove()); continue; }
      for (const tr of sb.querySelectorAll('.atlas-sb-trait')) {
        if (tr.closest('.acc-sb')) continue;
        const nm = norm((tr.querySelector('.atlas-sb-trait-name')?.textContent ?? '').replace(/[.:]\s*$/, ''));
        let spell = null;
        if (nm) for (const k of ABILITY_LISTS) for (const a of fm?.[k] ?? []) if (!spell && a && norm(a.name) === nm) spell = aoeFromAbility(a);
        const btn = tr.querySelector('.acc-sb-cast');
        if (!spell) { btn?.remove(); continue; }
        if (btn) continue;
        const b = document.createElement('span');
        b.className = 'acc-sb acc-sb-cast';
        b.textContent = L('🔥 Cast on the map', '🔥 Lanzar en el mapa');
        b.title = L('Places the template in the Atlas scene, rolls the saves and applies the damage.', 'Coloca la plantilla en la escena de Atlas, tira las salvaciones y aplica el daño.');
        for (const t of ['pointerdown', 'mousedown']) b.addEventListener(t, (ev) => ev.stopPropagation());
        b.addEventListener('click', (ev) => { ev.preventDefault(); ev.stopPropagation(); this.castFromSheet(file, spell); });
        tr.appendChild(b);
      }
    }
  }
  castFromSheet(file, spell) {
    const views = this.atlasViews();
    let view = null, tok = null;
    const pref = this.activeAtlasView();
    for (const v of [pref, ...views].filter(Boolean)) {
      const t = Object.values(v.store.getState().objects?.tokens ?? {}).find((x) => x.statblockPath === file.path);
      if (t) { view = v; tok = t; break; }
    }
    if (!view) view = pref;
    if (!view) { new Notice(L('Atlas Combat Companion: open an Atlas scene first.', 'Atlas Combat Companion: abre primero la escena de Atlas.')); return; }
    this.app.workspace.revealLeaf(view.leaf);
    this.app.workspace.setActiveLeaf(view.leaf, { focus: true });
    if (tok) { try { view.store.getState().setSelection([tok.id]); } catch (e) {} }
    this.startAoE(view, { ...spell, caster: tok?.name ?? file.basename });
  }

  applyHeal(view, tok, amount, label) {
    const res = this.changeHP(view, tok.id, amount);
    this.addCard(`💚 <b>${esc(label)}</b><br>${res}`, 'is-heal');
  }
  /** Rolls with Atlas' dice (animation + log). Returns {total, values, formula} or null. */
  atlasRoll(view, formula, src, label) {
    if (this.settings.atlasDice === false) return null;
    let dice = null;
    try { dice = view.serviceManager?.getToolController?.()?.getDiceTool?.(); } catch (e) {}
    if (!dice?.rollDice) return null;
    this.rollingOwn = true;
    try {
      const r = dice.rollDice(formula, { type: 'statblock', acc: true, tokenId: src?.tokenId, statblockPath: src?.statblockPath, tokenName: src?.tokenName, tokenImagePath: src?.tokenImagePath, abilityName: label });
      if (!r || typeof r.total !== 'number') return null;
      const values = (r.rolls ?? []).map((x) => (typeof x === 'number' ? x : x?.value ?? x?.result)).filter((x) => typeof x === 'number');
      return { total: r.total, values, formula: r.formula ?? formula };
    } catch (e) { console.warn('[Atlas Combat Companion] could not roll with Atlas dice', e); return null; }
    finally { this.rollingOwn = false; }
  }
  logRoll(view, { formula, total, rolls, label, src, mod }) {
    if (!this.settings.logToAtlas) return;
    try {
      view.store.getState().addDiceLogEntry({
        id: OWN_ROLL + Date.now() + '_' + Math.random().toString(36).slice(2, 8),
        timestamp: Date.now(), formula, rolls: (rolls ?? []).map(({ die, value, max }) => ({ die, value, max })),
        modifiers: mod ?? 0, total, crit: null, player: 'DM',
        source: { type: 'statblock', tokenId: src?.tokenId, statblockPath: src?.statblockPath, tokenName: src?.tokenName, tokenImagePath: src?.tokenImagePath, abilityName: label },
      });
    } catch (e) { console.warn('[Atlas Combat Companion] could not write to the dice log', e); }
  }

  // ───── damage / heal by hand ─────
  openAdjust(view) {
    view = view ?? this.activeAtlasView();
    if (!view) { new Notice(L('Atlas Combat Companion: open an Atlas scene.', 'Atlas Combat Companion: abre una escena de Atlas.')); return; }
    const ids = view.store.getState().selectedIds ?? [];
    if (!ids.length) { new Notice(L('Atlas Combat Companion: select one or more tokens first.', 'Atlas Combat Companion: selecciona uno o más tokens primero.')); return; }
    new AdjustModal(this.app, this, view, ids).open();
  }

  // ───── areas of effect ─────
  openAoE(view) {
    view = view ?? this.activeAtlasView();
    if (!view) { new Notice(L('Atlas Combat Companion: open an Atlas scene.', 'Atlas Combat Companion: abre una escena de Atlas.')); return; }
    new AoEModal(this.app, this, view).open();
  }
  startAoE(view, spell) {
    const st = view.store.getState();
    const prevTool = { ...st.measureTool };
    const prevActive = st.activeTool;
    const before = new Set(Object.keys(st.objects?.measures ?? {}));
    const shapeName = { circle: L('circle', 'círculo'), cone: L('cone', 'cono'), square: L('cube', 'cubo'), line: L('line', 'línea') }[spell.shape];
    const p = {
      kind: 'aoe-place', view, spell, before, prevTool, prevActive,
      message: `🔥 ${spell.name}: ${L(`${spell.size}-foot ${shapeName}. Draw the template on the map (click the origin and drag towards where it points).`, `${shapeName} de ${spell.size} pies. Dibuja la plantilla en el mapa (clic en el origen y arrastra hacia donde apunta).`)}`,
      onCancel: () => {
        window.clearTimeout(p.settle);
        if (p.upHandler) { document.removeEventListener('pointerup', p.upHandler, true); document.removeEventListener('mouseup', p.upHandler, true); }
        this.restoreTool(view, prevTool, prevActive);
      },
    };
    this.setPending(p);
    st.setMeasureTool({ mode: spell.shape, keep: true });
    st.setActiveTool('measure');
  }
  restoreTool(view, prevTool, prevActive) {
    try {
      const st = view.store.getState();
      if (prevTool) st.setMeasureTool({ mode: prevTool.mode, keep: prevTool.keep });
      st.setActiveTool(prevActive && prevActive !== 'measure' ? prevActive : 'move');
    } catch (e) {}
  }
  onMeasures(view, measures) {
    // Atlas creates the template on press and keeps changing it while you drag:
    // wait until the mouse is released (or it stops changing) before using it.
    const p = this.pending;
    const id = Object.keys(measures).find((k) => !p.before.has(k));
    if (!id) return;
    p.seenId = id;
    window.clearTimeout(p.settle);
    p.settle = window.setTimeout(() => this.finishPlacement(view, p), 1500);
    if (!p.upHandler) {
      p.upHandler = () => window.setTimeout(() => this.finishPlacement(view, p), 120);
      document.addEventListener('pointerup', p.upHandler, true);
      document.addEventListener('mouseup', p.upHandler, true);
    }
  }
  finishPlacement(view, p) {
    if (this.pending !== p || p.done) return;
    const measures = view.store.getState().objects?.measures ?? {};
    const ids = Object.keys(measures).filter((k) => !p.before.has(k));
    const id = ids[ids.length - 1];
    const m = id ? measures[id] : null;
    if (!m?.points || m.points.length < 2) return;
    p.done = true;
    window.clearTimeout(p.settle);
    if (p.upHandler) { document.removeEventListener('pointerup', p.upHandler, true); document.removeEventListener('mouseup', p.upHandler, true); }
    window.clearTimeout(p.timer);
    const st = view.store.getState();
    // Snap to the spell's exact size (keeping origin and direction)
    const grid = st.grid ?? {}; const cell = grid.size || 70; const unit = grid.unitDistance || 5;
    const px = (p.spell.size / unit) * cell;
    const [a, b] = m.points; const dx = b.x - a.x, dy = b.y - a.y; const len = Math.hypot(dx, dy) || 1;
    const nb = { x: a.x + (dx / len) * px, y: a.y + (dy / len) * px };
    const patch = { points: [a, nb] };
    if (p.spell.shape === 'line') patch.width = ((p.spell.width || 5) / unit) * cell;
    try { st.patchObject('measures', id, patch); } catch (e) { console.warn('[Atlas Combat Companion] could not resize the template', e); }
    this.restoreTool(view, p.prevTool, p.prevActive);
    this.pending = null;
    window.setTimeout(() => this.confirmAoE(view, p.spell, id), 250);
  }
  tokensInMeasure(view, id) {
    const st = view.store.getState();
    const m = st.objects?.measures?.[id];
    const toks = st.objects?.tokens ?? {};
    try {
      const ids = view.renderer?.measureRenderer?.tokensIn?.(id);
      if (Array.isArray(ids)) {
        // Atlas leaves out hidden tokens (meant for the player view): the GM wants them in.
        const out = new Set(ids.filter((x) => toks[x]));
        for (const t of Object.values(toks)) if ((t.isHidden || t.hidden) && !out.has(t.id) && pointInShape(m, t, st)) out.add(t.id);
        return [...out];
      }
    } catch (e) { console.warn('[Atlas Combat Companion] Atlas tokensIn failed, using own geometry', e); }
    return Object.values(toks).filter((t) => pointInShape(m, t, st)).map((t) => t.id);
  }
  // Visual effect Atlas already ships for templates (fire, frost, lightning, mist, radiance, shadow)
  aoeEffect(spell) {
    const t = norm(spell.type ?? '') + ' ' + norm(spell.name ?? '');
    if (/fuego|fire|llama|flame|ardient|burn/.test(t)) return 'fire';
    if (/frio|cold|hielo|ice|escarcha|frost/.test(t)) return 'frost';
    if (/relampago|rayo|lightning|electric|trueno|thunder/.test(t)) return 'lightning';
    if (/radiante|radiant|sagrad|sacred|holy/.test(t)) return 'radiance';
    if (/necrotic|oscur|dark|sombra|shadow/.test(t)) return 'shadow';
    if (/veneno|poison|acido|acid|niebla|fog|nube|cloud|bruma|mist/.test(t)) return 'mist';
    return null;
  }
  confirmAoE(view, spell, measureId) {
    const st = view.store.getState();
    const fx = this.aoeEffect(spell);
    const FX_COLOR = { fire: '#ec7500', frost: '#8ad1f8', lightning: '#086ddd', mist: '#ffffff', radiance: '#e0ac00', shadow: '#7852ee' };
    if (fx) try { st.patchObject('measures', measureId, { effect: fx, color: FX_COLOR[fx] }); } catch (e) {}
    const toks = st.objects?.tokens ?? {};
    const ids = this.tokensInMeasure(view, measureId).filter((id) => toks[id]?.kind !== 'prop');
    const box = document.createElement('div');
    box.className = 'acc-aoe-list';
    const checks = [];
    if (!ids.length) box.createDiv({ text: L('No tokens inside. Move the template with Atlas or cancel.', 'No hay tokens dentro. Mueve la plantilla con Atlas o cancela.') });
    else box.createDiv({ cls: 'acc-muted', text: L('Checked = caught in the area (they roll the save and take damage).', 'Marcados = reciben el área (tiran salvación y daño).') });
    for (const id of ids) {
      const lab = box.createDiv({ cls: 'acc-aoe-row' });
      const hp = this.hpOf(toks[id]);
      const cb = lab.createEl('input', { type: 'checkbox' }); cb.checked = !hp || hp.current > 0 || !(hp.max > 0);
      cb.title = L('Uncheck only who should NOT be affected', 'Desmarca solo a quien NO deba recibir el área');
      lab.createSpan({ text: ' ' + toks[id].name + (hp && hp.max > 0 ? ` (${L('HP', 'PG')} ${hp.current}/${hp.max})` : '') });
      checks.push({ id, cb });
    }
    const go = box.createEl('button', { text: L('Confirm and roll', 'Confirmar y tirar'), cls: 'mod-cta' });
    const recheck = box.createEl('button', { text: L('Recount', 'Recontar') });
    const p = {
      kind: 'aoe-confirm', view, spell, measureId, extraEl: box,
      message: `🔥 ${spell.name}: ${ids.length} ${L('token(s) inside.', 'token(s) dentro.')} ${spell.save >= 0 && spell.dc ? L(`${abilName(spell.save)} save DC ${spell.dc}`, `Salvación de ${abilName(spell.save)} CD ${spell.dc}`) : ''}`,
      onCancel: () => { if (this.settings.removeTemplate) try { view.store.getState().removeObjects([measureId]); } catch (e) {} },
    };
    go.onclick = () => {
      const chosen = checks.filter((c) => c.cb.checked).map((c) => c.id);
      window.clearTimeout(p.timer); this.pending = null;
      this.resolveAoE(view, spell, chosen, measureId);
      this.renderOverlays();
    };
    recheck.onclick = () => { window.clearTimeout(p.timer); this.pending = null; this.confirmAoE(view, spell, measureId); };
    this.setPending(p);
  }
  // Burst: the template grows from its origin with a flash (visual only)
  explode(view, measureId, fx) {
    const st = view.store.getState();
    const m = st.objects?.measures?.[measureId];
    if (!m?.points || m.points.length < 2) return;
    const full = m.points.map((p) => ({ ...p }));
    const a = full[0];
    const t0 = performance.now(), D = 600;
    const step = (now) => {
      const k = Math.min(1, (now - t0) / D);
      const e = Math.max(0.04, 1 - Math.pow(1 - k, 3));
      try { view.store.getState().patchObject('measures', measureId, { points: full.map((p, i) => (i === 0 ? p : { ...p, x: a.x + (p.x - a.x) * e, y: a.y + (p.y - a.y) * e })) }); } catch (er) { return; }
      if (k < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
    try {
      const vp = view.renderer?.getViewportInstance?.(); const cv = view.renderer?.getCanvasElement?.();
      if (!vp || !cv) return;
      const g = vp.toGlobal({ x: a.x, y: a.y }), ge = vp.toGlobal({ x: full[1].x, y: full[1].y });
      const shape = m.shape ?? m.mode;
      const r = shape === 'circle' ? Math.hypot(ge.x - g.x, ge.y - g.y) : Math.hypot(ge.x - g.x, ge.y - g.y) * 0.5;
      const cr = cv.getBoundingClientRect(), hr = view.containerEl.getBoundingClientRect();
      const cx = shape === 'circle' ? g.x : (g.x + ge.x) / 2, cy = shape === 'circle' ? g.y : (g.y + ge.y) / 2;
      const el = document.createElement('div');
      el.className = 'acc-burst acc-burst-' + (fx || 'fire');
      el.style.left = (cr.left - hr.left + cx - r) + 'px';
      el.style.top = (cr.top - hr.top + cy - r) + 'px';
      el.style.width = el.style.height = 2 * r + 'px';
      view.containerEl.appendChild(el);
      setTimeout(() => el.remove(), 1200);
    } catch (er) {}
  }
  resolveAoE(view, spell, ids, measureId) {
    const st = view.store.getState();
    const fx0 = this.aoeEffect(spell);
    if (fx0 && this.settings.explode !== false) this.explode(view, measureId, fx0);
    const toks = st.objects?.tokens ?? {};
    const dmgF = spell.damage ? parseFormula(spell.damage) : null;
    const dtype = spell.type ? (DAMAGE_TYPES[norm(spell.type)] ?? spell.type) : null;
    let dmg = null; let usedAtlas = false;
    if (dmgF && dmgF.dice.length + Math.abs(dmgF.mod) > 0) {
      const casterTok = Object.values(toks).find((t) => t.name === spell.caster);
      const a = this.atlasRoll(view, formulaText(dmgF).replace(/\s+/g, ''), { tokenId: casterTok?.id, statblockPath: casterTok?.statblockPath, tokenName: spell.caster, tokenImagePath: casterTok?.imagePath }, `${spell.name} · ${L('damage', 'daño')}${dtype ? ' ' + typeLabel(dtype) : ''}`);
      if (a) { usedAtlas = true; dmg = { rolls: [], total: Math.max(0, a.total), maxExtra: 0, mod: dmgF.mod, atlasValues: a.values }; }
      else dmg = rollFormula(dmgF);
    }
    const rest = () => {
      const lines = [];
      if (dmg) lines.push(`${L('Damage', 'Daño')} ${formulaText(dmgF)}${dtype ? ' ' + esc(typeLabel(dtype)) : ''}: ${rollText(dmg)} = <b>${dmg.total}</b>${spell.half ? L(' (half on a save)', ' (mitad si salva)') : ''}`);
      for (const id of ids) {
        const t = toks[id]; if (!t) continue;
        let txt = esc(t.name) + ': ';
        let saved = false;
        if (spell.save >= 0 && spell.dc) {
          const fm = fmOf(this.app, t.statblockPath);
          const bonus = saveBonus(fm, spell.save);
          const d = rnd(20); const tot = d + bonus;
          saved = tot >= spell.dc;
          txt += `${L('save', 'salva')} ${d}${bonus ? sgn(bonus) : ''} = ${tot} → ${saved ? L('<b>success</b>', '<b>éxito</b>') : L('<b>fail</b>', '<b>fallo</b>')}`;
          if (!fm) txt += L(' (no statblock: bonus 0)', ' (sin ficha: bono 0)');
        }
        if (dmg) {
          const base = saved ? (spell.half ? Math.floor(dmg.total / 2) : 0) : dmg.total;
          const mm = damageMultiplier(fmOf(this.app, t.statblockPath), dtype);
          const amount = applyMult(base, mm);
          if (mm.note && base > 0) txt += ` · ${mm.note}: ${base} → ${amount}`;
          if (amount > 0) txt += ' · ' + this.changeHP(view, id, -amount).replace(esc(t.name) + ': ', '');
          else txt += L(' · no damage', ' · sin daño');
        } else if (!saved && spell.effect) txt += ' · ' + esc(spell.effect);
        lines.push(txt);
      }
      if (!ids.length) lines.push(L('<i>No tokens checked: no damage applied.</i>', '<i>Ningún token marcado: no se ha aplicado daño.</i>'));
      if (dmg && !usedAtlas) this.logRoll(view, { formula: formulaText(dmgF), total: dmg.total, rolls: dmg.rolls, label: spell.name, src: { tokenName: spell.caster } });
      this.addCard(`🔥 <b>${esc(spell.name)}</b>${spell.dc ? ` · ${L('DC', 'CD')} ${spell.dc} ${abilName(spell.save)}` : ''}<br>${lines.join('<br>')}`, 'is-aoe');
    };
    if (usedAtlas) setTimeout(() => { try { rest(); } catch (e) { console.error('[Atlas Combat Companion]', e); } }, this.settings.diceDelay ?? 1200); else rest();
    if (this.settings.removeTemplate) setTimeout(() => { try { view.store.getState().removeObjects([measureId]); } catch (e) {} }, fx0 ? 4000 : 0);
  }
};

// Fallback geometry (in case Atlas doesn't expose tokensIn): does the token touch the template?
function pointInShape(m, tok, st) {
  if (!m?.points || m.points.length < 2) return false;
  const cell = st.grid?.size || 70;
  const sizeCells = { tiny: 0.5, small: 1, medium: 1, large: 2, huge: 3, gargantuan: 4 }[String(tok.size ?? '').toLowerCase()] ?? (Number(tok.size) || 1);
  const half = (sizeCells * cell) / 2 * 0.9;
  const pts = [];
  for (const ox of [-1, 0, 1]) for (const oy of [-1, 0, 1]) pts.push({ x: tok.x + ox * half, y: tok.y + oy * half });
  const [a, b] = m.points; const dx = b.x - a.x, dy = b.y - a.y; const Ln = Math.hypot(dx, dy); if (!Ln) return false;
  const ux = dx / Ln, uy = dy / Ln;
  const inside = (p) => {
    const px = p.x - a.x, py = p.y - a.y; const along = px * ux + py * uy; const across = Math.abs(-px * uy + py * ux);
    switch (m.shape ?? m.mode ?? m.kind ?? m.type) {
      case 'circle': return Math.hypot(px, py) <= Ln + 1;
      case 'cone': { const d = Math.hypot(px, py); if (d > Ln + 1 || d === 0) return d === 0; return Math.acos(Math.max(-1, Math.min(1, along / d))) <= (53.13 / 2) * Math.PI / 180 + 1e-6; }
      case 'square': return along >= -1 && along <= Ln + 1 && across <= Ln / 2 + 1;
      case 'line': return along >= -1 && along <= Ln + 1 && across <= (m.width ?? cell) / 2 + 1;
      default: return false;
    }
  };
  return pts.some(inside);
}

// ───────────────────────── modals ─────────────────────────
function presets() {
  return [
    { name: L('Fireball', 'Bola de fuego'), shape: 'circle', size: 20, save: 1, dc: 15, damage: '8d6', type: 'fire', half: true },
    { name: L('Burning Hands', 'Manos ardientes'), shape: 'cone', size: 15, save: 1, dc: 13, damage: '3d6', type: 'fire', half: true },
    { name: L('Thunderwave', 'Onda atronadora'), shape: 'square', size: 15, save: 2, dc: 13, damage: '2d8', type: 'thunder', half: true },
    { name: L('Lightning Bolt', 'Relámpago'), shape: 'line', size: 100, width: 5, save: 1, dc: 15, damage: '8d6', type: 'lightning', half: true },
    { name: L('Cone of Cold', 'Cono de frío'), shape: 'cone', size: 60, save: 2, dc: 17, damage: '8d8', type: 'cold', half: true },
    { name: L('Sleep', 'Dormir'), shape: 'circle', size: 5, save: 4, dc: 13, damage: '', half: false, effect: L('Incapacitated', 'Incapacitado') },
    { name: L('Grease', 'Grasa'), shape: 'square', size: 10, save: 1, dc: 13, damage: '', half: false, effect: L('Prone', 'Derribado') },
  ];
}

class AoEModal extends Modal {
  constructor(app, plugin, view) { super(app); this.plugin = plugin; this.view = view; }
  onOpen() {
    const { contentEl } = this;
    contentEl.addClass('acc-modal');
    contentEl.createEl('h3', { text: L('Area of effect', 'Área de efecto') });
    const st = this.view.store.getState();
    const toks = st.objects?.tokens ?? {};
    const sel = (st.selectedIds ?? []).map((i) => toks[i]).find(Boolean);
    const options = [];
    if (sel?.statblockPath) {
      const fm = fmOf(this.app, sel.statblockPath);
      for (const k of ABILITY_LISTS) for (const a of fm?.[k] ?? []) { const s = aoeFromAbility(a); if (s) options.push({ ...s, from: sel.name }); }
    }
    for (const p of presets()) options.push({ ...p, from: L('Preset', 'Plantilla') });
    const spell = { ...options[0], caster: sel?.name ?? '' };
    const fields = {};
    const fill = (s) => {
      Object.assign(spell, s);
      fields.name.setValue(s.name); fields.shape.setValue(s.shape); fields.size.setValue(String(s.size));
      fields.save.setValue(String(s.save ?? -1)); fields.dc.setValue(s.dc ? String(s.dc) : ''); fields.damage.setValue(s.damage ?? '');
      fields.type.setValue(s.type ?? ''); fields.half.setValue(!!s.half); fields.effect.setValue(s.effect ?? '');
    };
    new Setting(contentEl).setName(L('Spell or trait', 'Conjuro o rasgo')).setDesc(sel ? L(`Includes the areas in ${sel.name}'s statblock (selected token).`, `Incluye las áreas de la ficha de ${sel.name} (token seleccionado).`) : L('Select a token first to see the areas in its statblock.', 'Selecciona antes un token para ver las áreas de su ficha.'))
      .addDropdown((d) => { options.forEach((o, i) => d.addOption(String(i), `${o.name} · ${o.from}`)); d.onChange((v) => fill(options[+v])); });
    new Setting(contentEl).setName(L('Name', 'Nombre')).addText((t) => { fields.name = t; t.onChange((v) => (spell.name = v)); });
    new Setting(contentEl).setName(L('Shape', 'Forma')).addDropdown((d) => { fields.shape = d; d.addOptions({ circle: L('Circle / sphere (radius)', 'Círculo / esfera (radio)'), cone: L('Cone (length)', 'Cono (longitud)'), square: L('Cube (side)', 'Cubo (lado)'), line: L('Line (length, 5 ft wide)', 'Línea (longitud, 5 pies de ancho)') }); d.onChange((v) => (spell.shape = v)); });
    new Setting(contentEl).setName(L('Size (feet)', 'Tamaño (pies)')).addText((t) => { fields.size = t; t.inputEl.type = 'number'; t.onChange((v) => (spell.size = +v)); });
    new Setting(contentEl).setName(L('Saving throw', 'Salvación')).addDropdown((d) => { fields.save = d; d.addOption('-1', L('No save', 'Sin salvación')); ABIL.forEach((a, i) => d.addOption(String(i), abilName(i))); d.onChange((v) => (spell.save = +v)); });
    new Setting(contentEl).setName(L('DC', 'CD')).addText((t) => { fields.dc = t; t.inputEl.type = 'number'; t.onChange((v) => (spell.dc = +v || null)); });
    new Setting(contentEl).setName(L('Damage', 'Daño')).setDesc(L('Formula, e.g. 8d6. Empty if it deals no damage.', 'Fórmula, p. ej. 8d6. Vacío si no hace daño.')).addText((t) => { fields.damage = t; t.onChange((v) => (spell.damage = v)); });
    new Setting(contentEl).setName(L('Damage type', 'Tipo de daño')).setDesc(L('For resistances and immunities (fire, cold, thunder…).', 'Para resistencias e inmunidades (fuego, frío, trueno…).')).addText((t) => { fields.type = t; t.onChange((v) => (spell.type = v)); });
    new Setting(contentEl).setName(L('Half damage on a save', 'Mitad de daño si salva')).addToggle((t) => { fields.half = t; t.onChange((v) => (spell.half = v)); });
    new Setting(contentEl).setName(L('Effect on a failed save', 'Efecto si falla')).setDesc(L('Only noted (e.g. Incapacitated).', 'Solo se anota (p. ej. Incapacitado).')).addText((t) => { fields.effect = t; t.onChange((v) => (spell.effect = v)); });
    fill(options[0]);
    new Setting(contentEl).addButton((b) => b.setButtonText(L('Place on the map', 'Colocar en el mapa')).setCta().onClick(() => {
      if (!(spell.size > 0)) { new Notice(L('Enter a size in feet.', 'Pon un tamaño en pies.')); return; }
      this.close(); this.plugin.startAoE(this.view, { ...spell });
    }));
  }
  onClose() { this.contentEl.empty(); }
}

class AdjustModal extends Modal {
  constructor(app, plugin, view, ids) { super(app); this.plugin = plugin; this.view = view; this.ids = ids; }
  onOpen() {
    const { contentEl } = this;
    contentEl.addClass('acc-modal');
    const toks = this.view.store.getState().objects?.tokens ?? {};
    contentEl.createEl('h3', { text: L('Damage or heal', 'Dañar o curar') });
    contentEl.createDiv({ text: this.ids.map((i) => toks[i]?.name).filter(Boolean).join(', '), cls: 'acc-muted' });
    let val = '';
    new Setting(contentEl).setName(L('Amount or formula', 'Cantidad o fórmula')).setDesc(L('A number or dice (e.g. 2d4+2).', 'Número o dados (p. ej. 2d4+2).')).addText((t) => { t.onChange((v) => (val = v)); setTimeout(() => t.inputEl.focus(), 30); });
    let dtype = '';
    new Setting(contentEl).setName(L('Damage type (optional)', 'Tipo de daño (opcional)')).setDesc(L('Applies resistances, vulnerabilities and immunities.', 'Aplica resistencias, vulnerabilidades e inmunidades.')).addText((t) => t.setPlaceholder(L('fire, slashing…', 'fuego, cortante…')).onChange((v) => (dtype = v)));
    const run = (sign) => {
      const p = parseFormula(val); if (!p) { new Notice(L('Enter a number or a formula.', 'Escribe un número o una fórmula.')); return; }
      const r = rollFormula(p); const lines = [];
      const ty = dtype.trim() ? (DAMAGE_TYPES[norm(dtype)] ?? dtype.trim()) : null;
      for (const id of this.ids) {
        if (!toks[id]) continue;
        if (sign < 0 && ty) {
          const m = damageMultiplier(fmOf(this.app, toks[id].statblockPath), ty);
          const amt = applyMult(r.total, m);
          lines.push((m.note ? m.note + ': ' + r.total + ' → ' + amt + ' · ' : '') + this.plugin.changeHP(this.view, id, -amt));
        } else lines.push(this.plugin.changeHP(this.view, id, sign * r.total));
      }
      this.plugin.addCard(`${sign < 0 ? L('💥 Damage', '💥 Daño') : L('💚 Healing', '💚 Curación')} ${p.dice.length ? formulaText(p) + ' ' + rollText(r) + ' = ' : ''}<b>${r.total}</b><br>${lines.join('<br>')}`, sign < 0 ? 'is-hit' : 'is-heal');
      this.close();
    };
    new Setting(contentEl)
      .addButton((b) => b.setButtonText(L('Damage', 'Dañar')).setWarning().onClick(() => run(-1)))
      .addButton((b) => b.setButtonText(L('Heal', 'Curar')).setCta().onClick(() => run(1)))
      .addButton((b) => b.setButtonText(L('Temp HP', 'PG temporales')).onClick(() => {
        const p = parseFormula(val); if (!p) { new Notice(L('Enter a number or a formula.', 'Escribe un número o una fórmula.')); return; }
        const r = rollFormula(p); const lines = [];
        for (const id of this.ids) {
          if (!toks[id]) continue;
          const now = this.plugin.getTemp(this.view, id);
          const n = Math.max(now, r.total); // they don't stack: keep the higher
          this.plugin.setTemp(this.view, id, n);
          lines.push(`${esc(toks[id].name)}: ${L('temp HP', 'PG temporales')} ${now} → <b>${n}</b>`);
        }
        this.plugin.addCard(`🛡 ${L('Temp HP', 'PG temporales')} <b>${r.total}</b> ${L("(they don't stack)", '(no se acumulan)')}<br>${lines.join('<br>')}`, 'is-heal');
        this.close();
      }));
  }
  onClose() { this.contentEl.empty(); }
}

// ───────────────────────── settings ─────────────────────────
class AccSettings extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  display() {
    const { containerEl: c } = this; c.empty();
    const s = this.plugin.settings; const save = () => this.plugin.saveSettings();
    c.createEl('p', { text: L('This plugin does not modify Atlas: it listens to its rolls and changes HP with the same actions Atlas uses. It relies on Atlas internals, so an Atlas update may break it. Disable it and Atlas works as before.', 'Este plugin no modifica Atlas: escucha sus tiradas y cambia los PG con sus mismas acciones. Usa partes internas de Atlas, así que una actualización de Atlas puede romperlo. Si lo desactivas, Atlas sigue igual.') });
    new Setting(c).setName(L('Language', 'Idioma')).setDesc(L('Reload the plugin after changing it.', 'Recarga el plugin después de cambiarlo.')).addDropdown((d) => d.addOptions({ auto: L('Same as Obsidian', 'Como Obsidian'), en: 'English', es: 'Español' }).setValue(s.language).onChange((v) => { s.language = v; save(); }));
    new Setting(c).setName(L('Targeted attacks', 'Ataques con objetivo')).setDesc(L('After an attack roll from a statblock, click the target: it is compared with its AC, damage is rolled and subtracted.', 'Tras una tirada de ataque de una ficha, clicas al objetivo y se compara con su CA, se tira el daño y se resta.')).addToggle((t) => t.setValue(s.autoAttack).onChange((v) => { s.autoAttack = v; save(); }));
    new Setting(c).setName(L('Automatic healing', 'Curación automática')).setDesc(L('Rolls of traits that restore HP are added (to yourself, or to the token you click).', 'Las tiradas de rasgos que recuperan PG se suman (a uno mismo, o al token que clicas).')).addToggle((t) => t.setValue(s.autoHeal).onChange((v) => { s.autoHeal = v; save(); }));
    new Setting(c).setName(L('Critical hit rule', 'Regla de crítico')).addDropdown((d) => d.addOptions({ double: L('Rules as written: roll twice the dice', 'Oficial: tirar el doble de dados'), max: L('House rule: normal dice + extra dice at max', 'De la casa: dados normales + dados extra al máximo') }).setValue(s.critRule).onChange((v) => { s.critRule = v; save(); }));
    new Setting(c).setName(L("Roll damage with Atlas' animated dice", 'Tirar el daño con los dados animados de Atlas')).addToggle((t) => t.setValue(s.atlasDice).onChange((v) => { s.atlasDice = v; save(); }));
    new Setting(c).setName(L('Burst effect on area spells', 'Efecto de explosión en las áreas')).addToggle((t) => t.setValue(s.explode).onChange((v) => { s.explode = v; save(); }));
    new Setting(c).setName(L('Remove the area template after resolving', 'Borrar la plantilla de área al resolver')).addToggle((t) => t.setValue(s.removeTemplate).onChange((v) => { s.removeTemplate = v; save(); }));
    new Setting(c).setName(L("Write results to Atlas' dice log", 'Anotar en el registro de dados de Atlas')).addToggle((t) => t.setValue(s.logToAtlas).onChange((v) => { s.logToAtlas = v; save(); }));
    new Setting(c).setName(L('Seconds to pick a target', 'Segundos para elegir objetivo')).addText((t) => t.setValue(String(s.targetTimeout)).onChange((v) => { s.targetTimeout = Math.max(10, parseInt(v, 10) || 90); save(); }));
  }
}

module.exports.__test = { damagePartsFromDesc, damageMultiplier, typeList, parseFormula, rollFormula, healFromText, aoeFromAbility, saveBonus, findAbility, pointInShape, isAttack, setLang: (l) => { LANG = l; } };
