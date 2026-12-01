import { readFileSync, writeFileSync, copyFileSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
const cases = [
  {
    name: 'a postponed session is snapped anyway', file: 'lib/autocommit.js',
    from: `  if (deferredUntil > now) return { ...base, reason: 'deferred', deferredUntil };`,
    to: `  if (false) return { ...base, reason: 'deferred', deferredUntil };`,
    run: 'scripts/autocommit-test.mjs', expect: 'a postponed session is left alone until the moment passes',
  },
  {
    name: 'the notice re-announces history on open', file: 'client.js',
    from: `        if (!first && data?.notify !== false) setToast(latest);`,
    to: `        if (data?.notify !== false) setToast(latest);`,
    run: 'scripts/clienttest.mjs', expect: 'opening the tab does not re-announce old commits',
  },
  {
    name: 'the cadence input saves the wrong key', file: 'client.js',
    from: `onChange: (event) => saveSettings({ autocommitMinMinutes: Number(event.target.value) || 10 }).then(loadSnapshots),`,
    to: `onChange: (event) => saveSettings({ autocommitMaxMinutes: Number(event.target.value) || 10 }).then(loadSnapshots),`,
    run: 'scripts/clienttest.mjs', expect: 'the cadence is editable and saves its own key',
  },
  {
    name: 'the postpone button does not postpone', file: 'client.js',
    from: `          await postJson(API.autocommit, { action: 'snooze', session: toast.sessionId, minutes });`,
    to: `          await postJson(API.autocommit, { action: 'tick' });`,
    run: 'scripts/clienttest.mjs', expect: 'postponing asks the host to wait',
  },
  {
    name: 'the snooze route is missing', file: 'index.js',
    from: `          if (body?.action === 'snooze') {`,
    to: `          if (false) {`,
    run: 'scripts/hosttest.mjs', expect: '/autocommit refuses to postpone an unknown session',
  },
  {
    name: 'projects are not grouped by directory', file: 'index.js',
    from: '      const key = row.repoRoot || row.sessionId;',
    to: '      const key = row.sessionId;',
    run: 'scripts/hosttest.mjs', expect: '/autocommit groups sessions into projects',
  },
  {
    name: 'a fresh store shows no projects', file: 'index.js',
    from: '    for (const candidate of active) {',
    to: '    for (const candidate of []) {',
    run: 'scripts/hosttest.mjs', expect: 'the wall also lists sessions with no journal entry',
  },
  {
    name: 'a crowded project card cannot be unfolded', file: 'client.js',
    from: '              const sessions = open ? project.sessions : project.sessions.slice(0, 3);',
    to: '              const sessions = project.sessions;',
    run: 'scripts/clienttest.mjs', expect: 'a crowded project folds the rest of its sessions',
  },
];

let bad = 0;
for (const c of cases) {
  const original = readFileSync(c.file, 'utf8');
  const backup = c.file + '.bak-mut';
  copyFileSync(c.file, backup);
  const hits = original.split(c.from).length - 1;
  if (hits !== 1) { console.log(`MISS  ${c.name} — anchor matched ${hits} times`); bad += 1; rmSync(backup, { force: true }); continue; }
  writeFileSync(c.file, original.replace(c.from, () => c.to), 'utf8');
  let output = '';
  try {
    output = execFileSync('node', [c.run], { encoding: 'utf8', timeout: 400000 });
  } catch (error) {
    output = `${error.stdout ?? ''}${error.stderr ?? ''}`;
  } finally {
    copyFileSync(backup, c.file);
    rmSync(backup, { force: true });
  }
  const summary = output.slice(output.indexOf('checks FAILED:'));
  const red = output.includes('checks FAILED:') && summary.includes(c.expect);
  console.log(`${red ? 'RED ' : 'MISS'}  ${c.name}`);
  if (!red) { bad += 1; console.log(output.slice(-600)); }
}
console.log(bad === 0 ? 'every mutation turned its check red' : `${bad} mutation(s) did not bite`);
process.exitCode = bad === 0 ? 0 : 1;
