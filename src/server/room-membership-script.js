// @ts-check

// One room surface (roster, owner role or lobby) is one Redis hash. Beside the
// public fields (c: / d: of a roster, n: / j: / o / q of an owner, c: / m: of a
// lobby) it holds:
//   v:<sha1 of the key>  what each server contributes to that key's count. The
//                        digest keeps an erased name out of Redis when a forget
//                        store deletes only the public fields.
//   @                    the sum of what each server contributes
//   #                    version of the last change. It starts at the time of Redis
//                        and only grows, so it can run ahead of the clock
//   +                    how many changes had to be announced to the viewers
//   x                    digests erased in the last hour, with the time: a write
//                        for a membership that began before must not bring the
//                        name back
//   e                    the last owner change of each server in the last hour,
//                        so a command that Redis runs twice answers with the
//                        change again
// A hash without # is from 0.6.0-next.93 or older. Its counts name no server, so
// nobody could take them off again: the first write starts over.
// Every write carries the absolute contribution of one server. Repeating it
// changes nothing, whether the client or its connection sends it twice.
export const ROOM_MEMBERSHIP = `
local h, kind, mode = KEYS[1], ARGV[1], ARGV[2]
local owner = kind == 'owner'
local counts = owner and 'n:' or 'c:'
local rows = owner and 'j:' or kind == 'rooms' and 'm:' or 'd:'
local peers, erased, version, host, time
local result = {}

local function decode(raw) return raw and cjson.decode(raw) or {} end
local function store(field, map)
  if next(map) then redis.call('HSET', h, field, cjson.encode(map))
  else redis.call('HDEL', h, field) end
end
local function index(server, delta)
  local n = (peers[server] or 0) + delta
  peers[server] = n > 0 and n or nil
end
local function sum(map)
  local n = 0
  for _, share in pairs(map) do n = n + share end
  return n
end
local function others(map, id)
  for server in pairs(map) do
    if server ~= id then return true end
  end
end
local function clock()
  if not time then
    local t = redis.call('TIME')
    time = t[1] * 1000 + math.floor(t[2] / 1000)
  end
  return time
end
local function stamp()
  if version then return end
  version = clock()
  local last = tonumber(redis.call('HGET', h, '#')) or 0
  if last >= version then version = last + 1 end
  redis.call('HSET', h, '#', string.format('%.0f', version))
end
-- A server compares this number with the changes that reached its viewers.
local function visible() redis.call('HINCRBY', h, '+', 1) end
-- Forget what every server holds of a key, and that it was erased now.
local function erase(field, shares)
  for server, n in pairs(shares) do index(server, -n) end
  redis.call('HDEL', h, field)
  erased[field:sub(3)] = clock()
end
local function prune()
  local changed = false
  for d, at in pairs(erased) do
    if at < clock() - 3600000 then erased[d], changed = nil, true end
  end
  if changed then store('x', erased) end
end
local function finish()
  store('@', peers)
  if next(erased) then prune() end
  redis.call('EXPIRE', h, (next(peers) or next(erased)) and 3600 or 60)
end
-- Note the change a server made, and forget those of an hour ago.
local function note(id, op, reason)
  local last = decode(redis.call('HGET', h, 'e'))
  for server, change in pairs(last) do
    if change[3] < clock() - 3600000 then last[server] = nil end
  end
  last[id] = {op, reason, clock()}
  store('e', last)
end

-- Pick the host. A server that got no answer to earlier writes of this key
-- lists them in asked, and hears of the change one of them made.
local function announce(id, op, asked, from)
  if not owner then return result end
  local function changed(to, reason)
    visible()
    note(id, op, reason)
    return {to, reason, host or '', version}
  end
  local function again()
    local last = decode(redis.call('HGET', h, 'e'))
    for _, server in ipairs({id, from}) do
      local change = last[server]
      if change and (',' .. asked .. ','):find(',' .. change[1] .. ',', 1, true) then return change[2] end
    end
    return ''
  end
  if host then
    local held = redis.call('HMGET', h, 'n:' .. host, 'j:' .. host)
    if (tonumber(held[1]) or 0) > 0 and held[2] then
      return {host, again(), '', version}
    end
  end
  if mode == 'set' and tonumber(ARGV[5]) > 0 then
    redis.call('HSET', h, 'o', ARGV[4])
    return changed(ARGV[4], 'claimed')
  end
  if not host then return {'', again() == 'vacated' and 'vacated' or '', '', version} end
  local all, seqs, live = redis.call('HGETALL', h), {}, {}
  for i = 1, #all, 2 do
    local field = all[i]:sub(1, 2)
    if field == 'j:' then seqs[all[i]:sub(3)] = tonumber(all[i + 1])
    elseif field == 'n:' then live[all[i]:sub(3)] = tonumber(all[i + 1]) > 0 end
  end
  local best
  for k, seq in pairs(seqs) do
    if live[k] and (not best or seq < seqs[best] or (seq == seqs[best] and k < best)) then best = k end
  end
  if best then
    redis.call('HSET', h, 'o', best)
    return changed(best, 'succeeded')
  end
  redis.call('HDEL', h, 'o', 'q')
  return changed('', 'vacated')
end

if mode == 'set' then
  local id, k, count, data, op, from, since, checked = ARGV[3], ARGV[4], tonumber(ARGV[5]), ARGV[6], ARGV[7], ARGV[8], tonumber(ARGV[9]), ARGV[10] == '1'
  local field, asked, ends, known = ARGV[11], ARGV[12], tonumber(ARGV[13]), ARGV[14]
  local digest = field:sub(3)
  -- Others may have taken this server for dead already.
  if ends and clock() >= ends then return {0, 'late', '', 0} end
  local now = redis.call('HMGET', h, '@', field, counts .. k, rows .. k, 'o', 'x', '#')
  if not now[7] then
    redis.call('DEL', h)
    now = {}
  end
  peers, erased = decode(now[1]), decode(now[6])
  local shares, before, row = decode(now[2]), tonumber(now[3]) or 0, now[4]
  host = now[5]
  -- A server that lost its lease moves what it holds to its new id.
  if from ~= '' and shares[from] then
    index(from, -shares[from])
    index(id, shares[from])
    shares[id], shares[from] = (shares[id] or 0) + shares[from], nil
  end
  -- Only the public fields are gone: a forget store has deleted them. When Redis
  -- did not have this membership yet, that was before it began.
  if before <= 0 and next(shares) then
    local at = erased[digest] or 0
    local new = known == 'no' or (known == 'maybe' and not shares[id])
    stamp()
    erase(field, shares)
    if count > 0 and since and new then erased[digest] = math.max(at, math.min(clock(), since - 1)) end
    store('x', erased)
    shares = {}
  end
  -- A time still to come is from before the clock of Redis was set back. It
  -- counts only for a membership from before that, too.
  local at = erased[digest]
  if count > 0 and since and at and at >= since and (at <= clock() or since > clock()) then
    store('@', peers)
    return {0, 'erased', '', 0}
  end
  local old = shares[id] or 0
  -- A returning user must not inherit what a dead server left, and a dead
  -- server's member must not become host. Somebody has to look at the leases.
  if not checked and ((count > 0 and old == 0 and others(shares, id))
    or (owner and count == 0 and host == k and before - old <= 0 and others(peers, id))) then
    store('@', peers)
    store(field, shares)
    return {0, 'check', '', 0}
  end
  index(id, count - old)
  shares[id] = count > 0 and count or nil
  local total, status = sum(shares), ''
  local fresh = old == 0 and total == count
  stamp()
  if total == 0 then
    status = 'last'
    redis.call('HDEL', h, counts .. k, rows .. k)
  else
    if count > 0 and (fresh or not row) then
      row = owner and redis.call('HINCRBY', h, 'q', 1) or data
      redis.call('HSET', h, rows .. k, row)
    end
    if fresh or (old == count and total == count) then status = 'first' end
    redis.call('HSET', h, counts .. k, total)
  end
  store(field, shares)
  if total ~= before and (kind == 'rooms' or (not owner and (total == 0 or fresh))) then visible() end
  result = {total, status, row or '', version}
  local reply = announce(id, op, asked, from)
  reply[5] = clock()
  finish()
  return reply
end

if mode == 'purge' then
  local id, k, op, checked, field = ARGV[3], ARGV[4], ARGV[5], ARGV[6] == '1', ARGV[7]
  local now = redis.call('HMGET', h, '@', field, counts .. k, 'o', 'x', '#')
  if not now[6] then
    redis.call('DEL', h)
    now[4] = nil
  end
  peers, erased, host = decode(now[1]), decode(now[5]), now[4]
  if owner and host == k and not checked and others(peers, id) then return {0, 'check', '', 0} end
  stamp()
  redis.call('HDEL', h, counts .. k, rows .. k)
  erase(field, decode(now[2]))
  store('x', erased)
  if now[3] and not owner then visible() end
  result = {0, now[3] and 'last' or '', '', version}
  local reply = announce(id, op, op)
  reply[5] = clock()
  finish()
  return reply
end

-- mode 'keep': a quiet room must not expire.
if mode == 'keep' then
  if redis.call('HEXISTS', h, '#') == 0 then return 0 end
  erased = decode(redis.call('HGET', h, 'x'))
  if next(erased) then prune() end
  return redis.call('EXPIRE', h, 3600)
end

-- mode 'transfer': with 'ask' it only tells whether the transfer was made.
if mode == 'transfer' then
  local from, to, id, op, ask = ARGV[3], ARGV[4], ARGV[5], ARGV[6], ARGV[7] == '1'
  local now = redis.call('HMGET', h, 'o', 'j:' .. to, 'n:' .. to, 'e', '#')
  local last = decode(now[4])[id]
  if last and last[1] == op and last[2] == 'transferred' and now[1] == to then return {to, 'transferred', from, tonumber(now[5])} end
  if ask or not now[5] or now[1] ~= from or not now[2] or (tonumber(now[3]) or 0) <= 0 then return {now[1] or '', '', '', 0} end
  stamp()
  note(id, op, 'transferred')
  visible()
  redis.call('HSET', h, 'o', to)
  redis.call('EXPIRE', h, 3600)
  return {to, 'transferred', from, version}
end

-- mode 'reap': take the shares of dead servers off the given v: fields. The
-- key follows its field; a field alone has lost its public fields. The last
-- part picks the new host, when no dead server is left in the hash.
local id, op, dead, final = ARGV[3], ARGV[4], cjson.decode(ARGV[5]), ARGV[6] == '1'
local held = redis.call('HMGET', h, '@', 'x')
peers, erased = decode(held[1]), decode(held[2])
stamp()
for i = 7, #ARGV do
  local field, k = ARGV[i]:sub(1, 42), ARGV[i]:sub(43)
  local now = redis.call('HMGET', h, field, counts .. k, rows .. k)
  local shares, before = decode(now[1]), tonumber(now[2]) or 0
  if k == '' or before <= 0 then
    if next(shares) then
      erase(field, shares)
      store('x', erased)
    end
  else
    local found = false
    for server, n in pairs(shares) do
      if dead[server] then
        index(server, -n)
        shares[server], found = nil, true
      end
    end
    if found then
      local total = sum(shares)
      store(field, shares)
      if total > 0 then redis.call('HSET', h, counts .. k, total)
      else redis.call('HDEL', h, counts .. k, rows .. k) end
      if not owner and (total == 0 or kind == 'rooms') then
        visible()
        result[#result + 1] = {k, total, now[3] or '', version}
      end
    end
  end
end
if not final then
  store('@', peers)
  return result
end
if owner then
  local last = decode(redis.call('HGET', h, 'e'))
  for server in pairs(dead) do last[server] = nil end
  store('e', last)
end
host = owner and redis.call('HGET', h, 'o')
local reply = announce(id, op, op)
finish()
return reply
`;

// All servers of a cluster share one sorted set: server id, and when its lease
// ends on the Redis clock. One command renews a lease and tells who is alive.
// 'open' starts a lease, 'renew' prolongs one that has not ended, 'drop' removes
// one that holds nothing any more. A dead server stays listed for an hour, so
// every other server gets to see it.
export const ROOM_LEASES = `
local k, mode, id, ttl = KEYS[1], ARGV[1], ARGV[2], tonumber(ARGV[3])
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
if mode == 'drop' then
  redis.call('ZREM', k, id)
  return {1, now, {}, {}}
end
local ends = tonumber(redis.call('ZSCORE', k, id)) or 0
if mode == 'open' or (mode == 'renew' and ends > now) then
  ends = now + ttl
  redis.call('ZADD', k, ends, id)
  redis.call('ZREMRANGEBYSCORE', k, '-inf', now - 3600000)
  redis.call('PEXPIRE', k, 7200000)
end
local alive, dead, all = {}, {}, redis.call('ZRANGE', k, 0, -1, 'WITHSCORES')
for i = 1, #all, 2 do
  local list = tonumber(all[i + 1]) > now and alive or dead
  list[#list + 1] = all[i]
end
return {ends > now and 1 or 0, now, alive, dead}
`;
