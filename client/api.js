// REST client. One fetch per call; see CONTRACT.md "Web client".
export function createApi({ baseUrl = '', fetch = globalThis.fetch, getToken } = {}) {
  async function request(method, path, { body, auth = true } = {}) {
    const headers = {};
    if (auth) headers.Authorization = 'Bearer ' + getToken();
    const init = { method, headers };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    const res = await fetch(baseUrl + path, init);
    if (res.status === 204) return null;
    let data = null;
    try { data = await res.json(); } catch { data = null; }
    if (res.status < 200 || res.status > 299) {
      const code = (data && typeof data.error === 'string' && data.error) || 'http_' + res.status;
      const err = new Error((data && data.message) || code);
      err.status = res.status;
      err.error = code;
      err.data = data;
      if (data && typeof data.retry_after === 'number') err.retry_after = data.retry_after;
      throw err;
    }
    return data;
  }
  const seg = encodeURIComponent;
  return {
    register: (username, password) => request('POST', '/api/auth/register', { body: { username, password }, auth: false }),
    login: (username, password, code) => request('POST', '/api/auth/login', { body: code ? { username, password, code } : { username, password }, auth: false }),
    me: () => request('GET', '/api/users/@me'),
    listGuilds: () => request('GET', '/api/guilds'),
    createGuild: (name) => request('POST', '/api/guilds', { body: { name } }),
    getGuild: (id) => request('GET', `/api/guilds/${seg(id)}`),
    listChannels: (guildId) => request('GET', `/api/guilds/${seg(guildId)}/channels`),
    createChannel: (guildId, name, type) => request('POST', `/api/guilds/${seg(guildId)}/channels`, { body: type == null ? { name } : { name, type } }),
    listMembers: (guildId) => request('GET', `/api/guilds/${seg(guildId)}/members`),
    createInvite: (guildId) => request('POST', `/api/guilds/${seg(guildId)}/invites`),
    joinInvite: (code) => request('POST', `/api/invites/${seg(code)}`),
    listMessages: (channelId, { before, after, around, limit } = {}) => {
      const q = new URLSearchParams();
      if (before != null && before !== '') q.set('before', String(before));
      if (after != null && after !== '') q.set('after', String(after));
      if (around != null && around !== '') q.set('around', String(around));
      if (limit != null && limit !== '') q.set('limit', String(limit));
      const qs = q.toString();
      return request('GET', `/api/channels/${seg(channelId)}/messages` + (qs ? '?' + qs : ''));
    },
    // `extra` is the send-transform body (reply_to_id, attachment_ids, ...); it is merged after content.
    sendMessage: (channelId, content, extra) => request('POST', `/api/channels/${seg(channelId)}/messages`, { body: { content, ...extra } }),
    editMessage: (channelId, messageId, content) => request('PATCH', `/api/channels/${seg(channelId)}/messages/${seg(messageId)}`, { body: { content } }),
    deleteMessage: (channelId, messageId) => request('DELETE', `/api/channels/${seg(channelId)}/messages/${seg(messageId)}`),
    typing: (channelId) => request('POST', `/api/channels/${seg(channelId)}/typing`),
    logout: () => request('POST', '/api/auth/logout'),
    // Generic authenticated JSON call for feature routes: request('PUT', '/api/channels/1/pins/2').
    request: (method, path, body) => request(String(method).toUpperCase(), path, { body }),
    setPresence: (status) => request('POST', '/gateway/ops', { body: { op: 3, d: { status } } }),
  };
}
