'use strict';
// LiveKit Cloud adapter. Everything that touches the provider is here, so the rest of Givana Live never imports the SDK.
// - Credentials come ONLY from the environment (LIVEKIT_URL, LIVEKIT_API_KEY, LIVEKIT_API_SECRET); they are never stored, logged or returned.
// - Tokens are minted on the server with a short life and the smallest rights the role needs: a viewer can only subscribe; a guest can publish
//   only the sources the host allowed; only the host may manage the room. The host decides who is a guest, never the guest.
// - Tests pass `client` (a stand-in for the room-service calls); signing and webhook checks always use the real SDK.
const { AccessToken, RoomServiceClient, WebhookReceiver, TrackSource } = require('livekit-server-sdk');

const TTL = { HOST: 4 * 3600, GUEST: 2 * 3600, VIEWER: 2 * 3600 };   // seconds; a token is re-issued by /join, never extended in place
function createLiveKit({ env = process.env, client = null } = {}) {
  const url = env.LIVEKIT_URL || '', key = env.LIVEKIT_API_KEY || '', secret = env.LIVEKIT_API_SECRET || '';
  const configured = () => !!(url && key && secret && /^wss?:\/\//.test(url));
  const need = () => { if (!configured()) throw Object.assign(new Error('live video is not configured'), { code: 'LIVE_NOT_CONFIGURED', isAppError: true }); };
  const http = () => url.replace(/^wss:/, 'https:').replace(/^ws:/, 'http:');
  const rooms = () => client || (need(), new RoomServiceClient(http(), key, secret));

  // role: HOST | GUEST | VIEWER. perms (guest only): { audio, video }. Returns { token, url, expiresInS, identity }.
  async function token({ identity, name, room, role, perms = {} }) {
    need(); if (!identity || !room) throw new Error('identity and room are required');
    const at = new AccessToken(key, secret, { identity: String(identity), name: String(name || '').slice(0, 60), ttl: TTL[role] || TTL.VIEWER });
    const grant = { roomJoin: true, room, canSubscribe: true, canPublish: false, canPublishData: false, canUpdateOwnMetadata: false };
    if (role === 'HOST') { grant.canPublish = true; grant.canPublishData = true; grant.roomAdmin = true; grant.roomCreate = false; }
    if (role === 'GUEST') {
      const src = []; if (perms.audio) src.push(TrackSource.MICROPHONE); if (perms.video) src.push(TrackSource.CAMERA);
      grant.canPublish = src.length > 0; grant.canPublishSources = src;   // no screen share, no data channel
    }
    at.addGrant(grant);
    return { token: await at.toJwt(), url, expiresInS: TTL[role] || TTL.VIEWER, identity: String(identity) };
  }
  const createRoom = async (room, maxParticipants = 500) => rooms().createRoom({ name: room, emptyTimeout: 120, maxParticipants });
  const deleteRoom = async room => rooms().deleteRoom(room);
  const removeParticipant = async (room, identity) => rooms().removeParticipant(room, String(identity));
  // Change what a guest may publish while connected (mute / stop camera / revoke).
  const setPublishing = async (room, identity, { audio, video }) => {
    const src = []; if (audio) src.push(TrackSource.MICROPHONE); if (video) src.push(TrackSource.CAMERA);
    return rooms().updateParticipant(room, String(identity), undefined, { canPublish: src.length > 0, canSubscribe: true, canPublishData: false, canPublishSources: src });
  };
  // The signature is checked against the RAW body with the official SDK; a request that fails the check is rejected by the caller.
  async function verifyWebhook(rawBody, authHeader) { need(); return await new WebhookReceiver(key, secret).receive(String(rawBody), String(authHeader || '')); }
  return { configured, token, createRoom, deleteRoom, removeParticipant, setPublishing, verifyWebhook, publicUrl: () => (configured() ? url : null) };
}
module.exports = { createLiveKit, TTL };
