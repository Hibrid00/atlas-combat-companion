# Atlas Combat Companion

Combat automation for [Atlas VTT](https://atlas-vtt.dev) in Obsidian. Roll an attack from a statblock, click the target, and the plugin checks its AC, rolls the damage with Atlas' own animated dice and takes the HP off. Area spells work the same way: draw the template, everyone inside rolls the save, and damage is applied with half on a success.

> **Work in progress.** Atlas has no public API for this yet. The plugin reads Atlas' internal view state, so an Atlas update may break it. It never changes Atlas' files or code: disable it and Atlas works exactly as before.

Tested with Atlas VTT 0.22.x. Works with English and Spanish statblocks, and the interface follows Obsidian's language (English or Spanish).

## What it does

**Targeted attacks**
1. Click an attack in a token's statblock in Atlas (the d20 roll).
2. Click the target on the map.
3. The plugin compares the roll with the target's `ac`:
   - **Miss**: a card says so (a natural 1 always misses).
   - **Hit**: it reads the damage from the action ("Hit: 7 (1d8 + 3) slashing damage plus 3 (1d6) fire damage"), rolls it with Atlas' dice and updates the target's HP bar.
   - **Natural 20**: critical hit. Choose the rule in the settings: roll twice the dice (rules as written) or normal dice plus the extra dice at maximum (a common house rule).
   - If it can't read the damage, it asks you to roll it in Atlas and applies that roll.

**Damage types**: resistances, vulnerabilities and immunities from the target's statblock (`damage_resistances`, `damage_vulnerabilities`, `damage_immunities`) halve, double or cancel each part of the damage separately.

**Area spells with saves**
- A **ðŸ”¥ Cast on the map** button appears next to area spells and traits in Atlas' statblock view ("20-foot-radius sphereâ€¦ DC 15 Dexterity saving throwâ€¦ half as much damage").
- Or use the **ðŸ”¥ Area** button on the map. It lists the areas in the selected token's statblock plus presets (Fireball, Burning Hands, Thunderwave, Lightning Bolt, Cone of Cold, Sleep, Grease), and every field can be edited.
- Draw the template with Atlas' measure tool. The plugin snaps it to the exact size, shows who is inside (hidden tokens included) so you can untick anyone, rolls each save with that creature's bonus and applies the damage. It also turns on Atlas' animated template effect (fire, frost, lightningâ€¦) and adds a short burst.

**Healing**: traits and spells that restore HP ("regains 2d4 + 2 hit points") are applied to the caster, or to the token you click if it targets someone else.

**Â± HP**: select tokens and type a number or a formula to damage them (optionally with a damage type), heal them or give them temporary HP. Temporary HP is spent before HP and shows as a blue bar under the token.

Every result appears as a small card on the map and in Atlas' dice log.

## Install (beta, with BRAT)

1. Install **BRAT** from Obsidian's community plugins.
2. BRAT â†’ *Add beta plugin* â†’ paste `https://github.com/Hibrid00/atlas-combat-companion`.
3. Enable **Atlas Combat Companion** in *Settings â†’ Community plugins*.

Manual install: copy `main.js`, `manifest.json` and `styles.css` from the latest release to `<your vault>/.obsidian/plugins/atlas-combat-companion/`.

## Statblock fields it reads

Atlas' standard statblock frontmatter: `ac`, `hp`, `stats`, `saves`, `actions`, `bonus_actions`, `reactions`, `traits`, `legendary_actions`, `spells` and the three `damage_*` lists. The attack bonus and the damage come from the action's `desc`.

## Settings

Language Â· targeted attacks on/off Â· automatic healing on/off Â· critical hit rule Â· roll with Atlas' dice Â· burst effect Â· remove the template after resolving Â· write to Atlas' dice log Â· seconds to pick a target.

## Feedback

Bugs and ideas are welcome in the issues or in the Atlas VTT Discord (#-showcase). The most useful thing to send is the statblock action whose damage or area wasn't read correctly.

---

### En espaÃ±ol

Automatiza el combate en Atlas VTT. Tiras un ataque desde la ficha, clicas al objetivo, y el plugin lo compara con su CA, tira el daÃ±o con los dados de Atlas y resta los PG. Con las Ã¡reas (bola de fuego, cono de frÃ­oâ€¦) colocas la plantilla, cada criatura de dentro tira su salvaciÃ³n y se aplica el daÃ±o, la mitad si salva. Tiene en cuenta resistencias e inmunidades y PG temporales. Lee fichas en espaÃ±ol y en inglÃ©s, y la interfaz sale en el idioma de Obsidian.

## License

MIT
