const BASE = 'https://knowamazon.com';
const CORE = ['product', 'price-history', 'rank-history'];
const ACTIONS = ['catalog', 'describe', 'plan', 'run', 'asin-evidence'];
const DATA_ACTIONS = ['plan', 'run', 'asin-evidence'];
const makeEnvelope = (operation, data) => ({ schema_version: 1, operation, status: 'ok', ...data });

function parameter(name, display, type, defaultValue, actions, extra = {}) {
  return { name, displayName: display, type, default: defaultValue,
    ...(actions ? { displayOptions: { show: { action: actions } } } : {}), ...extra };
}
function parseParams(input) {
  let value;
  try { value = typeof input === 'string' ? JSON.parse(input) : input; }
  catch { throw new Error('Parameters must contain a valid JSON object'); }
  if (!value || typeof value !== 'object' || Array.isArray(value) || ['mode', 'marketplace', 'endpoint'].some(k => k in value)) {
    throw new Error('Parameters must be a JSON object without mode, marketplace or endpoint');
  }
  return value;
}
function checkParameter(key, value, schema) {
  const expected = { string: typeof value === 'string', integer: Number.isInteger(value),
    number: Number.isFinite(value), boolean: typeof value === 'boolean' };
  if ((schema.type in expected && !expected[schema.type]) || !['string', 'boolean', 'number'].includes(typeof value)
      || (typeof value === 'number' && !Number.isFinite(value))) throw new Error(`Invalid type for ${key}`);
  if (schema.enum && !schema.enum.includes(value)) throw new Error(`Unsupported value for ${key}`);
  if (typeof value === 'string' && (value.length < (schema.minLength ?? 0) || value.length > (schema.maxLength ?? Infinity)
      || (schema.pattern && !new RegExp(schema.pattern).test(value)))) throw new Error(`Invalid value for ${key}`);
  if (typeof value === 'number' && (value < (schema.minimum ?? -Infinity) || value > (schema.maximum ?? Infinity))) {
    throw new Error(`${key} is outside the catalog bounds`);
  }
}

class Session {
  constructor(fetch, cap, credentials) {
    this.fetch = fetch;
    this.limit = cap;
    this.credentials = credentials;
    this.reserved = 0;
    this.reported = 0;
    this.unknown = 0;
    this.stopped = false;
    this.contracts = new Map();
  }
  usage(mode) {
    return mode === 'demo' ? { limit: null, reserved: 0, reported: 0, unknown_request_counts: 0 }
      : { limit: this.limit, reserved: this.reserved, reported: this.reported, unknown_request_counts: this.unknown };
  }
  async catalog(market) {
    this.prices ??= await this.fetch(`${BASE}/prices.json`);
    return this.prices.endpoints.filter(spec => /^[a-z][a-z0-9-]*$/.test(spec.id) && spec.method === 'GET'
      && spec.path === `/v1/amazon/${spec.id}` && (!market || spec.marketplaces.includes(market)));
  }
  async describe(endpoint) {
    if (!(await this.catalog()).some(spec => spec.id === endpoint)) throw new Error('Unknown KnowAmazon REST read');
    if (!this.contracts.has(endpoint)) {
      const response = await this.fetch(`${BASE}/v1/catalog/capabilities/${endpoint}`);
      const contract = response.data?.capability;
      if (contract?.id !== endpoint || !contract.request_schema) throw new Error('Invalid catalog capability');
      this.contracts.set(endpoint, contract);
    }
    return this.contracts.get(endpoint);
  }
  async plan(endpoint, marketplace, mode, parameters) {
    const contract = await this.describe(endpoint);
    const spec = (await this.catalog(marketplace)).find(item => item.id === endpoint);
    if (!spec) throw new Error(`${endpoint} does not support marketplace ${marketplace}`);
    if (!['live','demo'].includes(mode)) throw new Error('Select demo or live mode');
    const combined = { ...parameters, marketplace, mode };
    const properties = contract.request_schema.properties ?? {};
    for (const key of contract.request_schema.required ?? []) {
      if (!(key in combined)) throw new Error(`Missing parameter ${key}`);
    }
    for (const [key, value] of Object.entries(combined)) {
      if (!Object.hasOwn(properties, key)) throw new Error(`Unknown parameter ${key}`);
      checkParameter(key, value, properties[key]);
    }
    if (Boolean(combined.startDate) !== Boolean(combined.endDate) || (combined.startDate && combined.startDate > combined.endDate)) {
      throw new Error('Provide an ordered startDate and endDate together');
    }
    const max = mode === 'demo' ? 0 : spec.live?.max_upstream_attempts;
    if (!Number.isInteger(max) || (mode === 'live' && max < 1)) throw new Error('No usable catalog attempt bound');
    const query = new URLSearchParams(combined);
    return { endpoint, marketplace, mode, url: `${BASE}${spec.path}?${query}`, catalog_revision: this.prices.revision, max_upstream_attempts: max };
  }
  async dispatch(request) {
    if (this.stopped && request.mode === 'live') throw new Error('Live dispatch stopped after an earlier request failure');
    const headers = {};
    const live = request.mode === 'live';
    if (live) {
      if (this.reserved + request.max_upstream_attempts > this.limit) throw new Error('Live attempt budget exceeded');
      const credential = await this.credentials();
      if (!credential?.apiKey) throw new Error('Configure a KnowAmazon workspace key for live requests');
      headers.Authorization = `Bearer ${credential.apiKey}`;
      this.reserved += request.max_upstream_attempts;
    }
    const observed = new Date().toISOString();
    let data;
    try { data = await this.fetch(request.url, headers); }
    catch (error) {
      if (live) {
        this.unknown++;
        if ([401, 402, 429].includes(error.httpStatus)) this.stopped = true;
      }
      throw error;
    }
    const count = data.requestCount;
    if (!Number.isInteger(count) || count < 0) {
      if (live) this.unknown++;
      throw new Error('Invalid upstream attempt count');
    }
    if (live) this.reported += count;
    if (count > request.max_upstream_attempts) {
      if (live) this.stopped = true;
      throw new Error('A response exceeded its catalog attempt bound');
    }
    if (data.mode !== request.mode || data.marketplace !== request.marketplace || typeof data.provider !== 'string'
        || (data.provider === 'sample') !== (request.mode === 'demo') || !Array.isArray(data.rows) || !Array.isArray(data.columns)) {
      throw new Error('Response did not match the requested data mode or schema');
    }
    return { request, provider: data.provider, observed_utc: observed, request_count: count, rows: data.rows,
      columns: data.columns, details: data.details ?? null };
  }
  async bundle(asins, marketplace, mode, includeKeywords, planOnly) {
    const values = asins.split(',').map(asin => asin.trim().toUpperCase());
    if (values.length < 1 || values.length > 5 || new Set(values).size !== values.length || values.some(asin => !/^[A-Z0-9]{10}$/.test(asin))) {
      throw new Error('Supply 1–5 distinct 10-character ASINs');
    }
    const endpoints = includeKeywords ? [...CORE, 'reverse-asin'] : CORE;
    const plan = [];
    for (const asin of values) for (const endpoint of endpoints) {
      const request = await this.plan(endpoint, marketplace, mode, { asin, limit: endpoint === 'product' ? 1 : 5 });
      plan.push({ asin, request });
    }
    const max = plan.reduce((total, item) => total + item.request.max_upstream_attempts, 0);
    const evidence = [];
    if (!planOnly) {
      if (this.reserved + max > this.limit && mode === 'live') throw new Error('The full ASIN evidence plan exceeds the remaining attempt budget');
      for (const [index, { asin, request }] of plan.entries()) {
        const row = { evidence_id: `E${String(index + 1).padStart(2, '0')}`, asin, endpoint: request.endpoint };
        if (this.stopped && mode === 'live') row.status = 'not_attempted';
        else {
          try {
            const result = await this.dispatch(request);
            const rows = result.rows.filter(item => String(item?.asin ?? '').toUpperCase() === asin);
            row.excluded_rows = result.rows.length - rows.length;
            row.status = row.excluded_rows ? 'partial' : rows.length ? 'ok' : 'empty';
            row.result = { ...result, rows };
          } catch (error) {
            Object.assign(row, { status: 'failed', error: error.message, http_status: error.httpStatus ?? null });
          }
        }
        evidence.push(row);
      }
    }
    return makeEnvelope('asin-evidence', { status: evidence.some(row => row.status !== 'ok') ? 'partial' : 'ok', mode,
      marketplace, asins: values, plan_only: planOnly, requests: plan.map(item => item.request),
      max_upstream_attempts: max, evidence, usage: this.usage(mode) });
  }
}

class KnowAmazon {
  description = {
    displayName: 'KnowAmazon', name: 'knowAmazon', group: ['transform'], version: 1,
    description: 'Plan and collect Amazon research with evidence and attempt limits', defaults: { name: 'KnowAmazon' },
    inputs: ['main'], outputs: ['main'], usableAsTool: true,
    credentials: [{ name: 'knowAmazonApi', required: false }],
    properties: [
      parameter('action', 'Action', 'options', 'catalog', null,
        { options: ACTIONS.map(value => ({ value, name: value.split('-').map(word => word[0].toUpperCase() + word.slice(1)).join(' ') })) }),
      parameter('marketplace', 'Marketplace', 'string', 'US', ['catalog', ...DATA_ACTIONS]),
      parameter('endpoint', 'Endpoint', 'string', 'search', ['describe', 'plan', 'run']),
      parameter('mode', 'Mode', 'options', 'demo', DATA_ACTIONS, { noDataExpression: true,
        options: [{ name: 'Demo', value: 'demo' }, { name: 'Live', value: 'live' }] }),
      parameter('parameters', 'Parameters JSON', 'json', '{}', ['plan', 'run']),
      parameter('asins', 'ASINs', 'string', '', ['asin-evidence'], { placeholder: 'DEMO000001,DEMO000002' }),
      parameter('includeKeywords', 'Include Reverse ASIN Keywords', 'boolean', false, ['asin-evidence']),
      parameter('planOnly', 'Plan Only', 'boolean', true, ['asin-evidence']),
      parameter('maxAttempts', 'Max Live Attempts per Node Execution', 'number', 0, ['run','asin-evidence'],
        { noDataExpression: true, typeOptions: { numberPrecision: 0, minValue: 0 } }),
    ],
  };

  async execute() {
    const items = this.getInputData();
    const cap = Number(this.getNodeParameter('maxAttempts', 0, 0));
    if (!Number.isSafeInteger(cap) || cap < 0) throw new Error('Max live attempts must be a nonnegative integer');
    const fetch = async (url, headers = {}) => {
      try {
        const result = await this.helpers.httpRequest({ url, method: 'GET', headers: { Accept: 'application/json', ...headers },
          json: true, timeout: 25000, disableFollowRedirect: true });
        if (!result || typeof result !== 'object') throw new Error();
        return result;
      } catch (error) {
        const status = Number(error.response?.status ?? error.httpCode ?? error.statusCode);
        const statusCode = Number.isInteger(status) && status >= 100 && status <= 599 ? status : null;
        throw Object.assign(new Error(statusCode ? `KnowAmazon returned HTTP ${statusCode}` : 'KnowAmazon request failed'), { httpStatus: statusCode });
      }
    };
    const session = new Session(fetch, cap, () => this.getCredentials('knowAmazonApi'));
    const output = [];
    for (let index = 0; index < items.length; index++) {
      const action = this.getNodeParameter('action', index);
      const market = this.getNodeParameter('marketplace', index, 'US').toUpperCase();
      const mode = this.getNodeParameter('mode', index, 'demo');
      const endpoint = this.getNodeParameter('endpoint', index, '');
      let result;
      if (action === 'catalog') {
        const endpoints = (await session.catalog(market)).map(({id, path, docs, marketplaces, required_inputs}) => ({id, path, docs, marketplaces, required_inputs}));
        result = makeEnvelope(action, { endpoints });
      } else if (action === 'describe') {
        result = makeEnvelope(action, { endpoint, capability: await session.describe(endpoint) });
      } else if (action === 'asin-evidence') {
        result = await session.bundle(this.getNodeParameter('asins', index), market, mode,
          this.getNodeParameter('includeKeywords', index), this.getNodeParameter('planOnly', index));
      } else {
        const plan = await session.plan(endpoint, market, mode, parseParams(this.getNodeParameter('parameters', index)));
        result = action === 'plan' ? makeEnvelope(action, { request: plan })
          : makeEnvelope(action, { ...await session.dispatch(plan), usage: session.usage(mode) });
      }
      output.push({ json: result, pairedItem: { item: index } });
    }
    return [output];
  }
}

module.exports = { KnowAmazon };
