import { createHash } from 'node:crypto';

// Every operation is one Redis script, including the roster and ownership
// checks. Only the open-intent hash holds erasure payloads. Queue members,
// retired IDs and receipt keys are opaque UUIDs. A worker slot has no lease:
// replacing a live process by timeout could lose its outstanding local steps.
const SCRIPT = `
local meta, seen, intents, job = KEYS[1], KEYS[2], KEYS[3], KEYS[4]
local roster, op, worker, incarnation, id = ARGV[1], ARGV[2], ARGV[3], ARGV[4], ARGV[5]
local workers = cjson.decode(roster)
local function fail(reason)
  return redis.error_reply('FORGET_CLUSTER ' .. reason)
end
local function validCount(n)
  return type(n) == 'number' and n >= 0 and n <= 9007199254740991 and n == math.floor(n)
end
local function validReceipt(value, body)
  if type(value) ~= 'table' or (value.status ~= 'completed' and value.status ~= 'failed') then return false end
  local uid = value.incarnation
  if type(uid) ~= 'string' or #uid ~= 36 or uid ~= string.lower(uid) or not uid:match('^%x%x%x%x%x%x%x%x%-%x%x%x%x%-%x%x%x%x%-%x%x%x%x%-%x%x%x%x%x%x%x%x%x%x%x%x$') then return false end
  if not validCount(value.rowsAffected) or type(value.surfaces) ~= 'table' then return false end
  -- Redis cjson decodes both [] and {} to an empty table. Require the
  -- object representation here too before releasing the last pending copy.
  if not next(value.surfaces) and not body:find('"surfaces"%s*:%s*{%s*}') then return false end
  for key, n in pairs(value.surfaces) do
    if type(key) ~= 'string' or not validCount(n) then return false end
  end
  return true
end
local known = redis.call('HGET', meta, 'roster')
if not known then
  if redis.call('EXISTS', meta, seen, intents) ~= 0 then return fail('missing worker roster') end
  redis.call('HSET', meta, 'roster', roster)
elseif known ~= roster then
  return fail('worker roster mismatch')
end

local field = 'holder:' .. worker
local holder = redis.call('HGET', meta, field)
if op == 'owner' then return {'owner', holder or '-'} end
if op == 'join' then
  if holder and holder ~= incarnation and holder ~= ARGV[6] then return {'held', holder} end
  redis.call('HSET', meta, field, incarnation)
  return {'ok'}
end
if op == 'leave' then
  if holder ~= incarnation then return {'left', 0} end
  return {'left', redis.call('HDEL', meta, field)}
end
if op ~= 'get' and op ~= 'abandon' and holder ~= incarnation then return fail('worker ownership lost') end

if op == 'pending' then
  local result = {'pending'}
  local queue = KEYS[4 + tonumber(ARGV[6])]
  for _, ref in ipairs(redis.call('ZRANGE', queue, 0, tonumber(ARGV[7]) - 1)) do
    local intent = redis.call('HGET', intents, ref)
    if not intent then return fail('missing erasure intent') end
    table.insert(result, ref)
    table.insert(result, intent)
  end
  return result
end

-- Read all participating key types before mutating them. Lua scripts isolate
-- concurrent commands but Redis does not roll back earlier writes on error.
local origin = redis.call('HGET', job, 'origin')
local retired = redis.call('SISMEMBER', seen, id) == 1
local open = redis.call('HEXISTS', intents, id) == 1
local result = {'request', origin or '-'}
local owed, originKnown, completed = 0, false, false
for i, slot in ipairs(workers) do
  if slot == origin then originKnown = true end
  local body = redis.call('HGET', job, 'slot:' .. slot)
  local queued = redis.call('ZSCORE', KEYS[4 + i], id)
  local done = false
  if body then
    local receipt = cjson.decode(body)
    if not validReceipt(receipt, body) then return fail('invalid receipt') end
    done = receipt.status == 'completed'
  end
  if origin then
    if done == (queued ~= false) then return fail('inconsistent worker receipt') end
  elseif body or queued then
    return fail('missing erasure request')
  end
  if queued then owed = owed + 1 end
  if slot == worker then completed = done end
  table.insert(result, body or '-')
end
if open ~= (owed > 0) or (origin and (not retired or not originKnown)) then
  return fail('inconsistent erasure request')
end
if op == 'get' then
  if not origin then return {'missing'} end
  return result
end
local function removeIntent()
  local match = redis.call('HGET', job, 'match')
  if match then
    redis.call('HDEL', meta, match)
    redis.call('HDEL', job, 'match')
  end
  redis.call('HDEL', intents, id)
end
if op == 'abandon' then
  for _, slot in ipairs(workers) do
    if redis.call('HEXISTS', meta, 'holder:' .. slot) == 1 then return fail('worker slot still held') end
  end
  if not open then return {'abandoned', 0} end
  for i = 1, #workers do redis.call('ZREM', KEYS[4 + i], id) end
  removeIntent()
  redis.call('DEL', job)
  return {'abandoned', 1}
end
if op == 'begin' then
  if retired then return fail('duplicate erasure id') end
  if ARGV[8] then
    local match = redis.call('HGET', meta, ARGV[8])
    if match and redis.call('HEXISTS', intents, match) == 1 then return {'joined', match} end
  end
  if redis.call('HLEN', intents) >= tonumber(ARGV[6]) then return fail('pending capacity reached') end
  -- The ID set is append-only, so its cardinality is a monotonic order even
  -- when multiple callers enqueue in the same millisecond.
  redis.call('SADD', seen, id)
  local order = redis.call('SCARD', seen)
  redis.call('HSET', intents, id, ARGV[7])
  redis.call('HSET', job, 'origin', worker)
  if ARGV[8] then
    redis.call('HSET', meta, ARGV[8], id)
    redis.call('HSET', job, 'match', ARGV[8])
  end
  for i = 1, #workers do redis.call('ZADD', KEYS[4 + i], order, id) end
  return {'ok'}
end
if op ~= 'record' or not origin then return fail('unknown erasure request') end
if completed then return {'ok'} end
redis.call('HSET', job, 'slot:' .. worker, ARGV[6])
if ARGV[7] == 'completed' then
  redis.call('ZREM', KEYS[4 + tonumber(ARGV[8])], id)
  if owed == 1 then
    removeIntent()
    redis.call('EXPIRE', job, ARGV[9])
  end
end
return {'ok'}
`;

// Neither time of a document ever goes back.
const MARK = `
for i = 3, #ARGV do
  local known = redis.call('HGET', KEYS[1], ARGV[i])
  local at, till = tonumber(ARGV[1]), tonumber(ARGV[2])
  if known then
    local a, u = known:match('^(%d+) (%d+)$')
    if not a then return redis.error_reply('FORGET_CLUSTER invalid document erasure') end
    at, till = math.max(at, tonumber(a)), math.max(till, tonumber(u))
  end
  redis.call('HSET', KEYS[1], ARGV[i], string.format('%.0f %.0f', at, till))
end
return 1
`;
const DIGEST = /^[A-Za-z0-9_-]{43}$/;

const SLOT = /^[A-Za-z0-9_-]{1,64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const name = value => typeof value === 'string' && SLOT.test(value);
const uuid = value => typeof value === 'string' && UUID.test(value);
const count = value => Number.isSafeInteger(value) && value >= 0;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function check(valid, reason = 'invalid Redis reply') {
	if (!valid) throw new Error('Redis cluster erasure: ' + reason);
}

function intentBody(value, id, workers) {
	check(object(value) && uuid(id) && value.id === id && workers.includes(value.origin) &&
		Array.isArray(value.shared) && value.shared.every(name) && object(value.run), 'invalid erasure intent');
	const { userId, tenantId, cascade } = value.run;
	check(typeof userId === 'string' && userId.length > 0 &&
		(tenantId === null || typeof tenantId === 'string') &&
		(typeof cascade === 'boolean' || object(cascade)), 'invalid erasure payload');
	return value;
}

function outcome(value, incarnation) {
	check(object(value) && uuid(incarnation), 'invalid worker receipt');
	const { status, rowsAffected, surfaces } = value;
	check((status === 'completed' || status === 'failed') && count(rowsAffected) &&
		object(surfaces) && (Object.getPrototypeOf(surfaces) === Object.prototype || Object.getPrototypeOf(surfaces) === null),
		'invalid worker receipt');
	const entries = Object.entries(surfaces);
	check(entries.every(([, n]) => count(n)), 'invalid surface count');
	// Never persist arbitrary error messages or a copy of the input.
	return { status, incarnation, rowsAffected, surfaces: Object.fromEntries(entries) };
}

/**
 * Coordinate cluster erasure through one Redis Cluster hash slot. Configure
 * Redis persistence and no eviction. Completed receipts expire, but the ID
 * set retains a UUID per request so a late retry cannot resurrect the payload.
 * Another hash keeps a digest and two times for each erased document.
 */
export function createRedisForgetClusterStore(redis, { namespace, workers, maxPending = 1000, receiptTtlSeconds = 86400 } = {}) {
	check(typeof redis?.eval === 'function', 'expected a Redis client with eval');
	check(name(namespace), 'invalid namespace');
	check(Array.isArray(workers) && workers.length >= 1 && workers.length <= 128 &&
		[...workers].every(name) && new Set(workers).size === workers.length, 'invalid worker roster');
	check(count(maxPending) && maxPending > 0 && count(receiptTtlSeconds) && receiptTtlSeconds > 0, 'invalid capacity or receipt TTL');
	const slots = Object.freeze([...workers].sort());
	const roster = JSON.stringify(slots);
	const prefix = 'svelte-realtime:{forget:' + namespace + '}:';
	const queues = slots.map(slot => prefix + 'pending:' + slot);
	const keys = [prefix + 'workers', prefix + 'ids', prefix + 'intents'];
	const documents = prefix + 'documents';
	function slot(worker) {
		const index = slots.indexOf(worker);
		check(index >= 0, 'unknown worker');
		return index + 1;
	}

	async function call(op, worker, incarnation, id, ...args) {
		if (op !== 'get' && op !== 'abandon') {
			slot(worker);
			if (op !== 'owner') check(uuid(incarnation), 'invalid incarnation');
		}
		if (['get', 'begin', 'record', 'abandon'].includes(op)) check(uuid(id), 'invalid erasure id');
		const reply = await redis.eval(SCRIPT, 4 + queues.length, ...keys, prefix + 'receipt:' + id, ...queues,
			roster, op, worker, incarnation, id, ...args);
		check(Array.isArray(reply) && reply.length > 0);
		return reply;
	}

	async function write(...args) {
		const reply = await call(...args);
		check(reply.length === 1 && reply[0] === 'ok');
		return true;
	}

	async function admit(worker, incarnation, intent, join) {
		const value = intentBody(intent, intent?.id, slots);
		check(value.origin === worker, 'origin must own the initiating worker');
		const serialized = JSON.stringify(value);
		const copy = intentBody(JSON.parse(serialized), value.id, slots);
		check(copy.origin === worker, 'invalid serialized origin');
		const args = [maxPending, serialized];
		if (join) {
			// Compare JSON data, ignoring object key order, the origin and per-call times and tokens.
			const { userId, tenantId, cascade } = copy.run;
			const key = JSON.stringify([userId, tenantId, cascade, copy.shared], (_, value) => object(value)
				? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
			args.push('match:' + createHash('sha256').update(key).digest('hex'));
		}
		const reply = await call('begin', worker, incarnation, copy.id, ...args);
		if (join && reply[0] === 'joined') {
			check(reply.length === 2 && uuid(reply[1]));
			return reply[1];
		}
		check(reply.length === 1 && reply[0] === 'ok');
		return copy.id;
	}

	return Object.freeze({
		workers: slots,
		async owner(worker) {
			const reply = await call('owner', worker, '', '');
			check(reply.length === 2 && reply[0] === 'owner' && (reply[1] === '-' || uuid(reply[1])));
			return reply[1] === '-' ? null : reply[1];
		},
		async join(worker, incarnation, replace) {
			check(replace == null || uuid(replace), 'invalid previous incarnation');
			const reply = await call('join', worker, incarnation, '', replace ?? '');
			check(reply[0] !== 'held', `worker slot ${worker} is still held by ${reply[1]}. If that process has stopped for certain, start with replace: await store.owner('${worker}'). Every running process needs a slot of its own.`);
			check(reply.length === 1 && reply[0] === 'ok');
			return true;
		},
		async leave(worker, incarnation) {
			const reply = await call('leave', worker, incarnation, '');
			check(reply.length === 2 && reply[0] === 'left' && (reply[1] === 0 || reply[1] === 1));
			return reply[1] === 1;
		},
		async begin(worker, incarnation, intent) {
			await admit(worker, incarnation, intent, false);
			return true;
		},
		async beginOrJoin(worker, incarnation, intent) {
			return admit(worker, incarnation, intent, true);
		},
		async abandon(id) {
			const reply = await call('abandon', '', '', id);
			check(reply.length === 2 && reply[0] === 'abandoned' && (reply[1] === 0 || reply[1] === 1));
			return reply[1] === 1;
		},
		async pending(worker, incarnation, limit) {
			check(count(limit) && limit > 0, 'invalid pending limit');
			const reply = await call('pending', worker, incarnation, '', slot(worker), limit);
			check(reply[0] === 'pending' && reply.length % 2 === 1 && (reply.length - 1) / 2 <= limit);
			const intents = [];
			for (let i = 1; i < reply.length; i += 2) {
				intents.push(intentBody(JSON.parse(reply[i + 1]), reply[i], slots));
			}
			return intents;
		},
		async record(worker, incarnation, id, receipt) {
			const body = outcome(receipt, incarnation);
			return write('record', worker, incarnation, id, JSON.stringify(body), body.status, slot(worker), receiptTtlSeconds);
		},
		async get(id) {
			const reply = await call('get', '', '', id);
			if (reply.length === 1 && reply[0] === 'missing') return null;
			check(reply.length === 2 + slots.length && reply[0] === 'request' && slots.includes(reply[1]));
			const workers = Object.fromEntries(slots.map((slot, i) => {
				const raw = reply[i + 2];
				if (raw === '-') return [slot, { status: 'pending' }];
				const receipt = JSON.parse(raw);
				return [slot, outcome(receipt, receipt?.incarnation)];
			}));
			return { id, origin: reply[1], workers };
		},
		async markErased(digests, { at, until }) {
			check(Array.isArray(digests) && digests.every(key => DIGEST.test(key)) && count(at) && count(until), 'invalid document erasure');
			for (let i = 0; i < digests.length; i += 500) check(await redis.eval(MARK, 1, documents, at, until, ...digests.slice(i, i + 500)) === 1);
			return true;
		},
		async erasure(digest) {
			check(DIGEST.test(digest), 'invalid document digest');
			const reply = await redis.eval("return redis.call('HGET', KEYS[1], ARGV[1]) or ''", 1, documents, digest);
			if (reply === '') return null;
			const [at, until] = String(reply).split(' ').map(Number);
			check(count(at) && count(until));
			return { at, until };
		}
	});
}
