// Process health for standalone Docker; Railway uses /health/ready at deployment.
const port = process.env.PORT ?? '3001';
if (!/^[0-9]{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) process.exit(1);
try {
  const response = await fetch(`http://127.0.0.1:${port}/health/live`, {
    signal: AbortSignal.timeout(2000), redirect: 'error',
  });
  process.exitCode = response.status === 200 ? 0 : 1;
} catch { process.exitCode = 1; }
