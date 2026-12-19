// Drop-in replacement for the Base44 SDK, backed by Supabase.
// Keeps the same `base44.entities.X.filter/list/get/create/update/delete/subscribe`,
// `base44.auth.*`, `base44.integrations.Core.UploadFile` and `base44.functions.invoke`
// shapes so the existing screens work without changes.
import { supabase } from './supabaseClient';

// ---------- Entity → table map (columns from base44/entities/*.jsonc) ----------
const SYSTEM_COLS = ['id', 'created_date', 'updated_date'];

const ENTITIES = {
  Block: { table: 'blocks', cols: ['blocker_id', 'blocked_id'], arrays: [] },
  DirectMessage: { table: 'direct_messages', cols: ['from_user_id', 'to_user_id', 'from_user_name', 'to_user_name', 'text', 'read'], arrays: [] },
  Encounter: { table: 'encounters', cols: ['user_id', 'encountered_user_id', 'encountered_user_name', 'encountered_avatar_url', 'encountered_bio', 'encountered_interests', 'last_seen_at', 'times_seen', 'meet_locations'], arrays: ['encountered_interests'] },
  FriendRequest: { table: 'friend_requests', cols: ['from_user_id', 'to_user_id', 'from_user_name', 'to_user_name', 'status'], arrays: [] },
  GroupChat: { table: 'group_chats', cols: ['name', 'created_by_id', 'member_ids', 'member_names', 'last_message', 'last_message_at'], arrays: ['member_ids', 'member_names'] },
  GroupMessage: { table: 'group_messages', cols: ['group_id', 'from_user_id', 'from_user_name', 'text'], arrays: [] },
  Hangout: { table: 'hangouts', cols: ['host_id', 'host_name', 'title', 'description', 'emoji', 'latitude', 'longitude', 'expires_at', 'duration_hours', 'attendee_ids', 'attendee_names', 'checked_in_ids', 'is_active'], arrays: ['attendee_ids', 'attendee_names', 'checked_in_ids'] },
  HangoutMessage: { table: 'hangout_messages', cols: ['hangout_id', 'user_id', 'user_name', 'text', 'reactions'], arrays: [] },
  MediaReaction: { table: 'media_reactions', cols: ['user_id', 'user_name', 'media_url', 'media_owner_id', 'type', 'comment'], arrays: [] },
  PhotoLike: { table: 'photo_likes', cols: ['user_id', 'photo_url', 'photo_owner_id'], arrays: [] },
  Report: { table: 'reports', cols: ['reporter_id', 'reporter_email', 'reported_user_id', 'reported_user_name', 'content_type', 'content_url', 'content_preview', 'reason', 'notes', 'status'], arrays: [] },
  UserLocation: { table: 'user_locations', cols: ['user_id', 'user_name', 'latitude', 'longitude', 'bio', 'avatar_color', 'avatar_url', 'banner_url', 'is_visible', 'interests', 'photos', 'videos', 'profile_theme', 'privacy_zones', 'deletion_scheduled_at'], arrays: ['interests', 'photos', 'videos'] },
};

const fail = (error) => {
  const err = new Error(error?.message || 'Request failed');
  err.status = error?.status || error?.code;
  err.data = error;
  throw err;
};

// Only send columns the table actually has (Base44 silently ignored extras)
const clean = (def, data) => {
  const out = {};
  for (const [k, v] of Object.entries(data || {})) {
    if (def.cols.includes(k)) out[k] = v === '' && k.endsWith('_id') ? null : v;
  }
  return out;
};

// PostgREST value formatting for or() strings
const pv = (v) => (v === null ? 'null' : typeof v === 'string' && /[,()]/.test(v) ? `"${v}"` : String(v));

const conditionToOr = (def, obj) => {
  const parts = Object.entries(obj).map(([k, v]) => {
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      if ('$in' in v) return def.arrays.includes(k) ? `${k}.ov.{${v.$in.join(',')}}` : `${k}.in.(${v.$in.map(pv).join(',')})`;
      if ('$gte' in v) return `${k}.gte.${pv(v.$gte)}`;
      if ('$lte' in v) return `${k}.lte.${pv(v.$lte)}`;
      if ('$ne' in v) return `${k}.neq.${pv(v.$ne)}`;
    }
    if (v === null) return `${k}.is.null`;
    if (def.arrays.includes(k)) return `${k}.cs.{${v}}`;
    return `${k}.eq.${pv(v)}`;
  });
  return parts.length === 1 ? parts[0] : `and(${parts.join(',')})`;
};

const applyFilter = (def, q, query = {}) => {
  for (const [k, v] of Object.entries(query)) {
    if (k === '$or') {
      q = q.or(v.map((c) => conditionToOr(def, c)).join(','));
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      if ('$in' in v) q = def.arrays.includes(k) ? q.overlaps(k, v.$in) : q.in(k, v.$in);
      if ('$nin' in v) q = q.not(k, 'in', `(${v.$nin.map(pv).join(',')})`);
      if ('$gte' in v) q = q.gte(k, v.$gte);
      if ('$gt' in v) q = q.gt(k, v.$gt);
      if ('$lte' in v) q = q.lte(k, v.$lte);
      if ('$lt' in v) q = q.lt(k, v.$lt);
      if ('$ne' in v) q = v.$ne === null ? q.not(k, 'is', null) : q.neq(k, v.$ne);
    } else if (v === null || v === undefined) {
      q = q.is(k, null);
    } else if (def.arrays.includes(k)) {
      // Base44: { member_ids: userId } means "array contains userId"
      q = q.contains(k, Array.isArray(v) ? v : [v]);
    } else {
      q = q.eq(k, v);
    }
  }
  return q;
};

const applySort = (q, sort, limit, skip) => {
  if (sort) {
    const desc = sort.startsWith('-');
    q = q.order(desc ? sort.slice(1) : sort, { ascending: !desc });
  }
  if (limit) {
    const from = skip || 0;
    q = q.range(from, from + limit - 1);
  }
  return q;
};

const makeEntity = (name, def) => ({
  async filter(query = {}, sort, limit, skip) {
    let q = applyFilter(def, supabase.from(def.table).select('*'), query);
    const { data, error } = await applySort(q, sort, limit, skip);
    if (error) fail(error);
    return data;
  },
  async list(sort, limit, skip) {
    const { data, error } = await applySort(supabase.from(def.table).select('*'), sort, limit, skip);
    if (error) fail(error);
    return data;
  },
  async get(id) {
    const { data, error } = await supabase.from(def.table).select('*').eq('id', id).single();
    if (error) fail(error);
    return data;
  },
  async create(payload) {
    const { data, error } = await supabase.from(def.table).insert(clean(def, payload)).select().single();
    if (error) fail(error);
    return data;
  },
  async bulkCreate(rows) {
    const { data, error } = await supabase.from(def.table).insert(rows.map((r) => clean(def, r))).select();
    if (error) fail(error);
    return data;
  },
  async update(id, payload) {
    const { data, error } = await supabase.from(def.table).update(clean(def, payload)).eq('id', id).select().maybeSingle();
    if (error) fail(error);
    return data;
  },
  async delete(id) {
    const { error } = await supabase.from(def.table).delete().eq('id', id);
    if (error) fail(error);
    return { id };
  },
  // Base44 event shape: { type: 'create' | 'update' | 'delete', id, data }
  subscribe(callback) {
    const channel = supabase
      .channel(`${def.table}-${Math.random().toString(36).slice(2)}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: def.table }, (payload) => {
        const type = { INSERT: 'create', UPDATE: 'update', DELETE: 'delete' }[payload.eventType];
        const row = payload.eventType === 'DELETE' ? payload.old : payload.new;
        callback({ type, id: row?.id, data: row });
      })
      .subscribe();
    return () => supabase.removeChannel(channel);
  },
});

const entities = Object.fromEntries(Object.entries(ENTITIES).map(([n, d]) => [n, makeEntity(n, d)]));

// ---------- Auth ----------
const auth = {
  async me() {
    const { data: { user }, error } = await supabase.auth.getUser();
    if (error || !user) {
      const err = new Error('Not authenticated');
      err.status = 401;
      throw err;
    }
    const { data: profile } = await supabase.from('profiles').select('*').eq('id', user.id).maybeSingle();
    return {
      ...(profile || {}),
      id: user.id,
      email: user.email,
      full_name: profile?.full_name || user.user_metadata?.full_name || '',
      role: profile?.role || 'user',
      created_date: profile?.created_date || user.created_at,
    };
  },
  async updateMe(data) {
    const { data: { user } } = await supabase.auth.getUser();
    const { data: row, error } = await supabase.from('profiles').update(data).eq('id', user.id).select().single();
    if (error) fail(error);
    return row;
  },
  async isAuthenticated() {
    const { data } = await supabase.auth.getSession();
    return !!data.session;
  },
  async loginViaEmailPassword(email, password) {
    const { data, error } = await supabase.auth.signInWithPassword({ email, password });
    if (error) fail(error);
    return data;
  },
  async register({ email, password, full_name }) {
    const { data, error } = await supabase.auth.signUp({
      email,
      password,
      options: { data: { full_name: full_name || '' } },
    });
    if (error) fail(error);
    return data;
  },
  async verifyOtp({ email, otpCode }) {
    const { data, error } = await supabase.auth.verifyOtp({ email, token: otpCode, type: 'email' });
    if (error) fail(error);
    return { access_token: data.session?.access_token };
  },
  async resendOtp(email) {
    const { error } = await supabase.auth.resend({ type: 'signup', email });
    if (error) fail(error);
  },
  setToken() {
    // Supabase stores the session itself
  },
  async resetPasswordRequest(email) {
    // ?token=supabase lets the existing ResetPassword page render; the real session
    // comes from the link and is picked up automatically by supabase-js.
    const { error } = await supabase.auth.resetPasswordForEmail(email, {
      redirectTo: `${window.location.origin}/reset-password?token=supabase`,
    });
    if (error) fail(error);
  },
  async resetPassword({ newPassword }) {
    const { error } = await supabase.auth.updateUser({ password: newPassword });
    if (error) fail(error);
    await supabase.auth.signOut();
  },
  async deleteMe() {
    const { error } = await supabase.rpc('delete_my_account');
    if (error) fail(error);
  },
  async logout(redirectUrl) {
    await supabase.auth.signOut();
    if (redirectUrl) window.location.href = redirectUrl;
  },
  redirectToLogin() {
    window.location.href = '/login';
  },
};

// ---------- File uploads ----------
const integrations = {
  Core: {
    async UploadFile({ file }) {
      const { data: { user } } = await supabase.auth.getUser();
      if (!user) fail({ message: 'Sign in to upload files', status: 401 });
      const ext = (file.name || '').split('.').pop() || 'bin';
      const path = `${user.id}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
      const { error } = await supabase.storage.from('media').upload(path, file, {
        contentType: file.type || undefined,
        upsert: false,
      });
      if (error) fail(error);
      const { data } = supabase.storage.from('media').getPublicUrl(path);
      return { file_url: data.publicUrl };
    },
  },
};

// ---------- Backend functions (Supabase Edge Functions) ----------
const functions = {
  async invoke(name, body) {
    const { data, error } = await supabase.functions.invoke(name, { body });
    if (error) {
      let message = error.message;
      try {
        const ctx = await error.context?.json?.();
        if (ctx?.error) message = ctx.error;
      } catch { /* ignore */ }
      return { data: { error: message } };
    }
    return { data };
  },
};

export const base44 = { entities, auth, integrations, functions };
export default base44;
