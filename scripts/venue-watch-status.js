#!/usr/bin/env node
const path = require('path');
const {
  readJson,
  readText,
  latestLogFile,
  classifyWatcherState,
} = require('../src/watcher-logic');

function parseArgs(argv) {
  const args = {
    projectDir: '/Users/jiake/workspace/venue',
    state: null,
    log: null,
    json: false,
  };
  for (let i = 2; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--project-dir') args.projectDir = argv[++i];
    else if (a === '--state') args.state = argv[++i];
    else if (a === '--log') args.log = argv[++i];
    else if (a === '--json') args.json = true;
    else if (a === '--help' || a === '-h') {
      console.log('Usage: node scripts/venue-watch-status.js [--project-dir DIR] [--state FILE] [--log FILE] [--json]');
      process.exit(0);
    }
  }
  return args;
}

function main() {
  const args = parseArgs(process.argv);
  const projectDir = args.projectDir;
  const statePath = args.state || path.join(projectDir, 'state', 'task-state.json');
  const logPath = args.log || latestLogFile(path.join(projectDir, 'logs'));
  const state = readJson(statePath);
  const logText = readText(logPath);
  const result = classifyWatcherState({ state, logText });
  const output = {
    ...result,
    statePath,
    logPath,
    checkedAt: new Date().toISOString(),
  };
  if (args.json) {
    console.log(JSON.stringify(output, null, 2));
  } else {
    console.log(`${output.action}: ${output.reason}`);
    console.log(`state=${statePath} phase=${output.phase || '(none)'} status=${output.status || '(none)'}`);
    console.log(`log=${logPath || '(none)'}`);
  }
}

main();
