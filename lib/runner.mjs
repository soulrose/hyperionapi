// Plane B — execute one request file: build → guard → validate → beforeRequest → auth → send (401 → refresh, retry once)
// → afterResponse tests → drift check.
import path from 'node:path';
import { parse, visit } from 'graphql';
import { loadRequest } from './project.mjs';
import { createVars, interpolate } from './vars.mjs';
import { resolveAuth, applyAuth, getToken, collectionAuth, requestAuth } from './auth.mjs';
import { RT_KINDS } from './realtime.mjs';
import { send } from './http.mjs';
import { loadSchema, validateQuery, driftErrors } from './schema.mjs';
import { runScript, createTestApi } from './script.mjs';
import { findHeader, setHeader } from './util.mjs';
import { xmlApi, soapFault } from './xml.mjs';

export function operationType(query, operationName) {
  try {
    const ops = parse(query).definitions.filter((d) => d.kind === 'OperationDefinition');
    const op = (operationName && ops.find((o) => o.name?.value === operationName)) || ops[0];
    return op?.operation ?? 'query';
  } catch {
    return 'query';
  }
}

/**
 * The operationName to send: the saved one while the query still defines it, else the query's own operation
 * (the query was edited to another operation — sending the old name makes the server answer "Unknown operation").
 */
export function effectiveOperationName(query, operationName) {
  try {
    const ops = parse(query).definitions.filter((d) => d.kind === 'OperationDefinition');
    if (operationName && ops.some((o) => o.name?.value === operationName)) return operationName;
    return ops.find((o) => o.name)?.name.value;
  } catch {
    return operationName; // not parseable yet: leave it for the server to report
  }
}

/**
 * A text with several operations → one runnable document each (GraphQL runs one per request): the operation, the
 * fragments it uses and only the variables it declares. [] when the text does not parse.
 */
export function splitOperations(query, variables = {}) {
  let doc;
  try {
    doc = parse(query);
  } catch {
    return [];
  }
  const source = (node) => query.slice(node.loc.start, node.loc.end);
  const fragments = new Map(doc.definitions.filter((d) => d.kind === 'FragmentDefinition').map((d) => [d.name.value, d]));
  return doc.definitions
    .filter((d) => d.kind === 'OperationDefinition')
    .map((op) => {
      const used = new Map();
      const collect = (node) =>
        visit(node, {
          FragmentSpread(spread) {
            const f = fragments.get(spread.name.value);
            if (f && !used.has(f.name.value)) {
              used.set(f.name.value, f);
              collect(f);
            }
          },
        });
      collect(op);
      const declared = (op.variableDefinitions ?? []).map((v) => v.variable.name.value).filter((n) => n in variables);
      return {
        name: op.name?.value ?? op.selectionSet.selections[0]?.name?.value ?? op.operation, // anonymous: its first field
        type: op.operation,
        query: [op, ...used.values()].map(source).join('\n\n'),
        variables: Object.fromEntries(declared.map((n) => [n, variables[n]])),
      };
    });
}

/**
 * One operation asking for several root fields → one runnable document per field, each with only the variables and
 * fragments it uses (GraphQL rejects a declared variable that is not used).
 */
export function splitFields(query, variables = {}) {
  const ops = splitOperations(query, variables);
  if (ops.length !== 1) return [];
  const src = ops[0].query;
  const doc = parse(src);
  const op = doc.definitions.find((d) => d.kind === 'OperationDefinition');
  const fields = op.selectionSet.selections;
  if (fields.length < 2 || fields.some((f) => f.kind !== 'Field')) return [];
  const source = (node) => src.slice(node.loc.start, node.loc.end);
  const fragments = new Map(doc.definitions.filter((d) => d.kind === 'FragmentDefinition').map((d) => [d.name.value, d]));
  return fields.map((field) => {
    const names = new Set();
    const used = new Map();
    const collect = (node) =>
      visit(node, {
        Variable(v) {
          names.add(v.name.value);
        },
        FragmentSpread(spread) {
          const f = fragments.get(spread.name.value);
          if (f && !used.has(f.name.value)) {
            used.set(f.name.value, f);
            collect(f);
          }
        },
      });
    collect(field);
    const defs = (op.variableDefinitions ?? []).filter((d) => names.has(d.variable.name.value));
    const head = [op.operation, op.name?.value].filter(Boolean).join(' ') + (defs.length ? `(${defs.map(source).join(', ')})` : '');
    return {
      name: field.alias?.value ?? field.name.value,
      type: op.operation,
      query: [`${head} {\n  ${source(field)}\n}`, ...[...used.values()].map(source)].join('\n\n'),
      variables: Object.fromEntries(defs.map((d) => d.variable.name.value).filter((n) => n in variables).map((n) => [n, variables[n]])),
    };
  });
}

/** The REST body box as typed: JSON is kept as data (so {{vars}} inside it stay typed), anything else as text; empty or null = no body. */
export function parseBody(text) {
  if (text == null) return undefined;
  const t = String(text).trim();
  if (!t || t === 'null') return undefined;
  try {
    return JSON.parse(t);
  } catch {
    return String(text);
  }
}

const merge = (...objs) => Object.assign({}, ...objs.filter(Boolean));

/**
 * opts: { project, env, data, flow, runtime, saveToken, confirm, log, validate }
 * Shared `runtime`/`flow` objects let consecutive requests pass values along.
 */
export async function runRequest(file, opts) {
  const { project, env } = opts;
  const log = opts.log ?? (() => {});
  const { request, collection, folders } = await loadRequest(file);
  const name = request.metadata?.name ?? path.basename(file, '.req.yaml');
  const result = { name, file, kind: request.kind, status: null, timeMs: null, tests: [], warnings: [], error: null };
  if (RT_KINDS[request.kind]) {
    result.error = `${request.kind} is a persistent connection — open it in the app and press Connect (not supported in flow / hyperion run)`;
    return result;
  }

  const vars = createVars({
    global: project.config.variables,
    collection: merge(collection.config.variables, ...folders.map((f) => f.variables), request.variables),
    env,
    data: opts.data,
    flow: opts.flow,
    runtime: opts.runtime,
    secrets: project.secrets,
  });
  const ctx = { project, env, collection, vars, saveToken: opts.saveToken, log, plane: 'execution' };

  // ---- build raw request (templates still unresolved)
  const exec = merge(collection.config.execution, ...folders.map((f) => f.execution), request.execution);
  // the UI may send the request's own auth/headers as edited (not yet saved)
  const ov = opts.override ?? {};
  const reqHeaders = ov.headers !== undefined ? ov.headers : request.execution?.headers ?? request.headers;
  const reqAuth = ov.auth !== undefined ? ov.auth : requestAuth(request, env.name);
  const scripts = ov.scripts !== undefined ? ov.scripts : request.scripts; // as edited in the Scripts tab
  const headers = merge(collection.config.execution?.headers, ...folders.map((f) => f.execution?.headers ?? f.headers), reqHeaders);
  const auth = resolveAuth(collectionAuth(collection.config, env.name), ...folders.map((f) => f.execution?.auth ?? f.auth), reqAuth);
  const isSoap = request.kind === 'SoapRequest';
  const isGraphQL = request.kind !== 'HttpRequest' && !isSoap;
  // SOAP: the file's soapVersion / action / envelope, with the app's unsaved edits on top
  const soap = isSoap ? { ...pick(request, SOAP_FIELDS), ...(ov.soap ?? {}) } : null;
  const raw = isSoap
    ? { method: 'POST', url: request.url ?? exec.url, headers: { ...headers }, query: undefined, body: String(soap.envelope ?? '') }
    : isGraphQL
    ? {
        method: 'POST',
        url: exec.url,
        headers,
        query: request.payload?.query ?? '',
        variables: { ...(request.payload?.variables ?? {}) },
        operationName: request.payload?.operationName,
      }
    : { method: (request.method ?? 'GET').toUpperCase(), url: request.url, headers, query: undefined, params: request.params, body: request.body };

  if (isSoap) soapHeaders(raw.headers, soap);
  if (opts.override?.query != null) raw.query = opts.override.query;
  if (opts.override?.variables != null) raw.variables = { ...opts.override.variables };
  if (!isGraphQL && !isSoap && opts.override && 'body' in opts.override) raw.body = parseBody(opts.override.body);
  if (isGraphQL) raw.operationName = effectiveOperationName(raw.query, raw.operationName);

  // ---- prod guard
  const opType = isGraphQL ? operationType(raw.query, raw.operationName) : null;
  // SOAP is always POST: an operation counts as a write when its name (or the SOAPAction's last part) says so
  const soapOp = isSoap ? String(soap.operation || String(soap.action ?? '').split(/[/#:]/).pop() || '') : '';
  const writes = isGraphQL ? opType === 'mutation' : isSoap ? SOAP_WRITE.test(soapOp) : !['GET', 'HEAD', 'OPTIONS'].includes(raw.method);
  const confirmName = raw.operationName ?? name;
  result.operation = { type: opType, name: isSoap ? soapOp || undefined : raw.operationName };
  // confirm: true = the app sends writes on protected envs as-is (user's choice); the CLI still needs --confirm <name>
  if (env.protected && writes && opts.confirm !== true && opts.confirm !== confirmName) {
    result.blocked = true;
    result.error = `blocked: ${isGraphQL ? 'mutation' : isSoap ? `SOAP ${soapOp}` : raw.method} on protected env "${env.name}" — confirm with --confirm ${confirmName}`;
    return result;
  }

  // ---- local validation against cached schema (warn only: Dev schema may be ahead of/behind Prod)
  if (isGraphQL && opts.validate !== false) {
    const s = await loadSchema(ctx).catch((e) => ({ error: e }));
    if (s?.schema) {
      result.schemaSource = s.meta;
      for (const m of validateQuery(s.schema, raw.query)) result.warnings.push(`schema (${s.meta.source}): ${m}`);
      if (s.meta.stale) result.warnings.push('schema cache is stale — run "hyperion schema sync"');
    } else if (s?.error) result.warnings.push(`schema load failed: ${s.error.message}`);
  }

  // ---- $req: scripts see resolved values on get(), set() writes literal values
  const resolve = (v) => interpolate(v, vars);
  const $req = {
    get url() { return resolve(raw.url); },
    set url(v) { raw.url = v; },
    get query() { return raw.query; },
    set query(v) { raw.query = v; },
    get method() { return raw.method; },
    // REST body / SOAP envelope (templates unresolved)
    get body() { return raw.body; },
    set body(v) { raw.body = v; },
    headers: {
      get: (k) => resolve(raw.headers[findHeader(raw.headers, k)]),
      set: (k, v) => setHeader(raw.headers, k, v),
      delete: (k) => delete raw.headers[findHeader(raw.headers, k)],
    },
    variables: {
      get: (k) => resolve(raw.variables?.[k]),
      set: (k, v) => void ((raw.variables ??= {})[k] = v),
    },
  };
  const tests = createTestApi();
  const scriptApi = {
    $req,
    $env: { get: (k) => vars.get(k), set: (k, v) => void (vars.runtime[k] = v), where: (k) => vars.whereIs(k) },
    $secret: { get: (k) => vars.secret(k) },
    $flow: { get: (k) => vars.flow[k], set: (k, v) => void (vars.flow[k] = v) },
    $http: httpApi(env),
    $auth: {
      token: async () => (auth?.type === 'tokenEndpoint' ? getToken(auth.tokenEndpoint ?? auth, ctx) : null),
      refresh: async () => (auth?.type === 'tokenEndpoint' ? getToken(auth.tokenEndpoint ?? auth, ctx, { force: true }) : null),
    },
    $test: tests.$test,
    $expect: tests.$expect,
    console: { log: (...a) => log(`console: ${a.map(String).join(' ')}`) },
  };

  try {
    await runScript(scripts?.beforeRequest, scriptApi, { label: `${name} beforeRequest` });

    // ---- resolve templates
    const missing = [];
    const final = {
      method: raw.method,
      url: interpolate(raw.url, vars, missing),
      headers: interpolate(raw.headers, vars, missing),
    };
    let body;
    if (isGraphQL) {
      body = { query: raw.query, variables: interpolate(raw.variables, vars, missing) };
      if (raw.operationName) body.operationName = raw.operationName;
    } else if (isSoap) body = String(interpolate(raw.body, vars, missing) ?? '');
    else if (raw.body !== undefined) body = interpolate(raw.body, vars, missing);
    if (!isGraphQL && raw.params) {
      const u = new URL(final.url);
      for (const [k, v] of Object.entries(interpolate(raw.params, vars, missing))) u.searchParams.set(k, v);
      final.url = u.toString();
    }
    if (missing.length) throw new Error(`unresolved variables: ${[...new Set(missing)].map((m) => `{{${m}}}`).join(', ')}`);
    if (body !== undefined && typeof body !== 'string') {
      if (!findHeader(final.headers, 'content-type')) final.headers['Content-Type'] = 'application/json';
      body = JSON.stringify(body);
    }
    result.request = { method: final.method, url: final.url, body: isGraphQL ? JSON.parse(body) : body };

    // ---- auth + send (401 → force refresh, retry once)
    const sendOnce = async (force) => {
      const r = { ...final, headers: { ...final.headers } };
      result.warnings.push(...(await applyAuth(auth, r, ctx, { force })));
      return send({ ...r, body, timeoutMs: exec.timeoutMs ?? request.timeoutMs });
    };
    let res = await sendOnce(false);
    if (res.status === 401 && auth?.type === 'tokenEndpoint') {
      log('token: got 401, refreshing and retrying once');
      res = await sendOnce(true);
    }
    result.status = res.status;
    result.timeMs = res.timeMs;
    result.size = res.size;
    result.response = { status: res.status, headers: res.headers, json: res.json, text: res.json ? undefined : res.text };

    for (const m of driftErrors(res.json)) result.warnings.push(`schema drift — target rejects what the schema source allowed: ${m}`);

    if (isSoap) {
      const fault = soapFault(res.text);
      if (fault) {
        result.soapFault = fault;
        result.warnings.push(`SOAP Fault: ${fault.code} — ${fault.string}`);
      }
    }

    const $res = { status: res.status, headers: res.headers, json: res.json, text: res.text, timeMs: res.timeMs, ...xmlApi(res.text) };
    $req.variables.get = (k) => result.request.body?.variables?.[k];
    await runScript(scripts?.afterResponse, { ...scriptApi, $res }, { label: `${name} afterResponse` });
  } catch (err) {
    result.error = err.message;
  }
  result.tests = await tests.results();
  // Without tests: HTTP must be < 400 and, for GraphQL, the response must carry no errors[].
  const gqlErrors = isGraphQL && Array.isArray(result.response?.json?.errors) && result.response.json.errors.length > 0;
  result.passed = !result.error && result.status != null && result.tests.every((t) => t.pass) && (result.tests.length > 0 || (result.status < 400 && !gqlErrors && !result.soapFault));
  return result;
}

/** What a SoapRequest file keeps besides url / auth / headers / scripts. */
export const SOAP_FIELDS = ['soapVersion', 'action', 'envelope', 'wsdl', 'operation'];
const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o[k] != null).map((k) => [k, o[k]]));
const SOAP_WRITE = /^(create|add|insert|update|set|save|put|post|delete|remove|cancel|submit|book|register|approve|reject)/i;

/** SOAP 1.1: text/xml + SOAPAction; 1.2: application/soap+xml with action=. A Content-Type / SOAPAction the user set wins. */
function soapHeaders(headers, soap) {
  const action = String(soap.action ?? '');
  if (String(soap.soapVersion ?? '1.1') === '1.2') {
    if (!findHeader(headers, 'content-type')) headers['Content-Type'] = `application/soap+xml; charset=utf-8${action ? `; action="${action}"` : ''}`;
  } else {
    if (!findHeader(headers, 'content-type')) headers['Content-Type'] = 'text/xml; charset=utf-8';
    if (!findHeader(headers, 'soapaction')) headers.SOAPAction = `"${action}"`;
  }
}

function httpApi(env) {
  const allowed = (url) => {
    if (!env.httpAllowlist?.length) return;
    const host = new URL(url).host;
    if (!env.httpAllowlist.includes(host)) throw new Error(`$http: host ${host} not in httpAllowlist of env ${env.name}`);
  };
  const call = (method) => async (url, { headers = {}, body, timeoutMs } = {}) => {
    allowed(url);
    const h = { ...headers };
    if (body !== undefined && typeof body !== 'string' && !findHeader(h, 'content-type')) h['Content-Type'] = 'application/json';
    return send({ method, url, headers: h, body: body === undefined || typeof body === 'string' ? body : JSON.stringify(body), timeoutMs });
  };
  return { get: call('GET'), post: call('POST'), put: call('PUT'), patch: call('PATCH'), delete: call('DELETE') };
}
