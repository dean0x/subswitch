// Plain JavaScript, because a worker thread does not get the TypeScript loader in each Node version.
try { await fetch(process.argv[2]); } catch { /* The guard refuses the call. */ }
