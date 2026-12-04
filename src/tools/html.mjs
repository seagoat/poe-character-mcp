// Presentation tools: render self-contained HTML views of the account data.
//   render_stash_html      PoE1 stash / bag / equipment grid
//   render_character_html  PoE2 character sheet (equipment, skills, tree
//                          jewels, passive tree + simplified SVG preview)
// The HTML is written under <pipelineRoot>/reports and can be opened in a
// browser or opened in DSH's sidebar browser through the loopback URL returned
// by the tool.
import { z } from 'zod';
import { loadConfig } from '../config.mjs';
import { json, safe } from './util.mjs';

export function registerHtmlTools(server) {
  server.registerTool(
    'render_stash_html',
    {
      title: 'Render stash/bag/equipment HTML (PoE1)',
      description:
        'Render a self-contained, interactive HTML page for the PoE1 stash tabs, inventory bag and equipped items: ' +
        'real item sizes (w×h), rarity-coloured tiles, item icons, tab metadata, in-game position labels ' +
        '(row/column/size), tab navigation and search. Writes reports/stash-view-<snapshot>.html (+ latest-stash.html) ' +
        'and returns the path. PoE2 has no stash API, so this tool is PoE1-only.',
      inputSchema: {
        game: z.enum(['poe1', 'poe2']).optional().describe('poe1 (default); poe2 is rejected because it has no stash'),
        snapshot: z.string().optional().describe('"latest" (default) or a PoE1 snapshot id'),
        tab: z.union([z.string(), z.number()]).optional().describe('Only render one stash tab (name substring or index)'),
        includeEmpty: z.boolean().optional().describe('Include empty stash tabs in the HTML (default true)'),
        open: z.boolean().optional().describe('Open the generated HTML in the default browser (default false)')
      }
    },
    safe(async (args = {}) => {
      if (args.game === 'poe2') {
        throw new Error('PoE2 has no public stash/bag API, so there is nothing to render as a stash grid. Use character/game="poe2".');
      }
      const cfg = loadConfig();
      let render;
      try {
        render = await import('../html/stash-view.mjs');
      } catch (error) {
        throw new Error('HTML viewer module is not available: ' + error.message);
      }
      const result = await render.renderStashHtml(cfg, args);
      if (args.open) {
        try {
          const { spawn } = await import('node:child_process');
          spawn('cmd.exe', ['/c', 'start', '', result.path], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
          result.opened = true;
        } catch (error) {
          result.opened = false;
          result.openError = error.message;
        }
      }
      return json(result);
    })
  );

  server.registerTool(
    'render_character_html',
    {
      title: 'Render PoE2 character HTML (equipment/skills/jewels/talents)',
      description:
        'Render a self-contained, interactive HTML page for a PoE2 character from the latest (or a named) WeGame snapshot: ' +
        'equipped items (icons, rarity, ilvl, socketed runes/jewels, mods), skill gem groups (gem sockets, levels, ' +
        'support gems, per-tab stats), passive-tree jewels, and the allocated passive tree (main tree + weapon sets + ' +
        'ascendancy) with a simplified SVG graph (allocated nodes, notable/keystone/jewel-socket highlight, weapon-set ' +
        'rings) plus searchable equipment/skill/jewel/talent lists. Writes reports/character-view-<snapshot>.html ' +
        '(+ latest-character.html) and returns path, counts and a loopback URL that the DSH sidebar browser can render ' +
        '(url = <base>latest-character.html). PoE2 has no public stash/bag API, so there is no stash section; use ' +
        'render_stash_html for PoE1. game defaults to poe2.',
      inputSchema: {
        game: z.enum(['poe1', 'poe2']).optional().describe('poe2 (default); poe1 is rejected, use render_stash_html for PoE1'),
        snapshot: z.string().optional().describe('"latest" (default) or a PoE2 snapshot id'),
        open: z.boolean().optional().describe('Open the generated HTML in the default browser (default false)')
      }
    },
    safe(async (args = {}) => {
      if (args.game === 'poe1') {
        throw new Error(
          'render_character_html is PoE2-only. Use render_stash_html for the PoE1 stash/bag/equipment view, ' +
          'or pass game="poe2" (the default).'
        );
      }
      const cfg = loadConfig();
      if (!cfg.poe2 || !cfg.poe2.enabled) {
        throw new Error('PoE2 is disabled in config (poe2.enabled=false / POE2_ENABLED=0)');
      }
      let render;
      try {
        render = await import('../html/character-view.mjs');
      } catch (error) {
        throw new Error('PoE2 HTML viewer module is not available: ' + error.message);
      }
      const result = await render.renderPoe2Html(cfg, args);
      if (args.open) {
        try {
          const { spawn } = await import('node:child_process');
          spawn('cmd.exe', ['/c', 'start', '', result.path], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
          result.opened = true;
        } catch (error) {
          result.opened = false;
          result.openError = error.message;
        }
      }
      return json(result);
    })
  );
}
