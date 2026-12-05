function parseArgs(argv = process.argv.slice(2)) {
  const getValue = keys => {
    for (let i = 0; i < argv.length; i += 1) {
      const arg = argv[i];
      for (const key of keys) {
        if (arg === key) return argv[i + 1] || '';
        if (arg.startsWith(`${key}=`)) return arg.slice(key.length + 1);
      }
    }
    return '';
  };
  return {
    has: flag => argv.includes(flag),
    get: flag => getValue([flag]) || null,
    getValue,
    raw: argv,
  };
}

module.exports = { parseArgs };
