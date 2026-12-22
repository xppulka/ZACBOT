/** Scripts Lua: operações que precisam ser atômicas entre instâncias. */
function defineCommands(redis) {
  redis.defineCommand('waLockRenew', {
    // -1 = a trava não é minha; -2 = pediram para encerrar; >= 0 = tamanho da fila
    numberOfKeys: 3, // trava, fila, pedido de encerramento
    lua: `
      if redis.call('GET', KEYS[1]) ~= ARGV[1] then return -1 end
      redis.call('PEXPIRE', KEYS[1], ARGV[2])
      if redis.call('EXISTS', KEYS[3]) == 1 then return -2 end
      return redis.call('LLEN', KEYS[2])`,
  });
  redis.defineCommand('waLockRelease', {
    numberOfKeys: 1,
    lua: `if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end return 0`,
  });
  redis.defineCommand('waEnqueue', {
    // Devolve o registro que já existia, 'FULL' ou 'OK'
    numberOfKeys: 2, // registro, fila
    lua: `
      local current = redis.call('GET', KEYS[1])
      if current then return current end
      if redis.call('LLEN', KEYS[2]) >= tonumber(ARGV[4]) then return 'FULL' end
      redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
      redis.call('RPUSH', KEYS[2], ARGV[3])
      return 'OK'`,
  });
}

module.exports = { defineCommands };
