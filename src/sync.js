const crypto = require('node:crypto');

const clients = new Map(); // clientId -> { id, res, connectedAt, keepAlive }

function registerClient(res, requestedId) {
  const clientId = String(requestedId || '').trim() || crypto.randomUUID();

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
  res.flushHeaders?.();

  // Replace existing connection for same clientId if reconnecting
  const existing = clients.get(clientId);
  if (existing) {
    clearInterval(existing.keepAlive);
    try {
      existing.res.end();
    } catch {}
    clients.delete(clientId);
  }

  const keepAlive = setInterval(() => {
    if (res.writableEnded) {
      cleanup();
      return;
    }
    try {
      res.write(`: ping ${Date.now()}\n\n`);
    } catch {
      cleanup();
    }
  }, 15000);

  const entry = {
    id: clientId,
    res,
    connectedAt: new Date().toISOString(),
    keepAlive
  };
  clients.set(clientId, entry);

  const cleanup = () => {
    clearInterval(keepAlive);
    if (clients.get(clientId) === entry) {
      clients.delete(clientId);
      broadcast('sync_clients', { count: clients.size });
    }
  };

  res.on('close', cleanup);
  res.on('error', cleanup);

  // Send welcome event + broadcast updated live device count
  sendRaw(res, 'sync_hello', {
    clientId,
    count: clients.size,
    timestamp: new Date().toISOString()
  });
  broadcast('sync_clients', { count: clients.size }, { excludeClientId: clientId });

  return clientId;
}

function sendRaw(res, event, data) {
  if (!res || res.writableEnded) return false;
  try {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    return true;
  } catch {
    return false;
  }
}

function broadcast(event, data = {}, { excludeClientId } = {}) {
  for (const [id, client] of clients.entries()) {
    if (excludeClientId && id === excludeClientId) continue;
    const ok = sendRaw(client.res, event, data);
    if (!ok) {
      clearInterval(client.keepAlive);
      clients.delete(id);
    }
  }
}

function getClientCount() {
  return clients.size;
}

module.exports = {
  registerClient,
  broadcast,
  getClientCount
};
