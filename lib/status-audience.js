// Zero MD — shared WhatsApp Status audience builder (batch 36, Dec 24).
// ONE builder for BOTH .upstatus and .ssong (their identical getViewers
// copies are deleted) so the delivered list can never drift from the
// account's status privacy setting again.
//
// THE RULE (user report Dec 24 ~18:58): the statusJidList IS the
// delivery list. The server does NOT re-filter it by the account's
// privacy setting — a status posted with a harvested superset list
// goes to everyone on that list. So the privacy setting is the
// authority and the harvested contact list is only the pool it
// filters. The old getViewers got this backwards in four ways:
//   (1) Group participants were harvested into the pool
//       UNCONDITIONALLY — under "contacts" privacy (the default, the
//       type the old code never handled) every group participant got
//       the status even though they are not contacts. That alone is
//       the reported "goes to everyone".
//   (2) A failed privacy IQ query fell back to the FULL harvested
//       set (fail-OPEN broadcast). Now it THROWS — fail closed.
//   (3) A whitelist that parsed empty skipped filtering entirely
//       (`if (type === 'whitelist' && listed.size)`), so the full
//       harvested set was sent. Now an empty whitelist means own +
//       owners only.
//   (4) Whitelist dropped owners that were not listed (only self
//       was exempted). Owners + self are ALWAYS included — the owner
//       must see the status in My Status and the tester must see it.
// Pool = own + owners + synced contacts ONLY. Group participants
// enter ONLY under 'all'/'everyone' privacy (the only setting where
// "everyone" is what the user asked for). A whitelisted person is
// added even when they are not a synced contact — "Only share with
// X" must reach X. Unknown privacy type or IQ failure throws
// honestly instead of silently broadcasting.
export function normalizePn(jid) {
  const value = String(jid || '').trim();
  if (!value) return null;
  if (/^\d+$/.test(value)) return value + '@s.whatsapp.net';
  if (!value.endsWith('@s.whatsapp.net')) return null;
  return value.split(':')[0].split('@')[0] + '@s.whatsapp.net';
}

function findList(node) {
  if (!node || typeof node !== 'object') return null;
  if (node.tag === 'list') return node;
  for (const child of node.content || []) {
    const found = findList(child);
    if (found) return found;
  }
  return null;
}

export async function getStatusAudience(sock, owners) {
  const own = normalizePn(sock?.user?.id || sock?.user?.phoneNumber);
  const ownerSet = new Set();
  for (const owner of owners || []) {
    const pn = normalizePn(owner);
    if (pn) ownerSet.add(pn);
  }
  // Pool: synced contacts ONLY. Group participants are not contacts
  // and are never harvested here (see the 'all' branch below).
  const contacts = new Set();
  const source = sock?.contacts || sock?.store?.contacts || {};
  const entries = source instanceof Map ? [...source.entries()] : Object.entries(source);
  for (const [jid, contact] of entries) {
    for (const candidate of [contact?.phoneNumber, contact?.id, contact?.jid, jid]) {
      const pn = normalizePn(candidate);
      if (pn) contacts.add(pn);
    }
  }
  // The account's status privacy setting (same IQ the old code used).
  // Any failure here throws — NEVER fall back to the harvested set.
  let privacyType;
  let listed;
  try {
    const result = await sock.query({
      tag: 'iq', attrs: { to: 's.whatsapp.net', type: 'get', xmlns: 'status' },
      content: [{ tag: 'privacy', attrs: {} }],
    });
    const list = findList(result);
    privacyType = list?.attrs?.type || 'contacts';
    listed = new Set((list?.content || []).map((u) => normalizePn(u?.attrs?.jid)).filter(Boolean));
  } catch (error) {
    throw new Error('Status privacy query failed — refusing to broadcast to the harvested list: ' + (error?.message || error));
  }
  const audience = new Set();
  if (own) audience.add(own);
  for (const owner of ownerSet) audience.add(owner);
  if (privacyType === 'whitelist') {
    // Only the listed people (+ own + owners, always).
    for (const jid of listed) audience.add(jid);
  } else if (privacyType === 'blacklist') {
    // Contacts except the listed people (+ own + owners, always).
    for (const contact of contacts) if (!listed.has(contact)) audience.add(contact);
  } else if (privacyType === 'contacts') {
    // Contacts only (+ own + owners, always). Group participants are
    // NOT contacts and stay out — this was the reported leak.
    for (const contact of contacts) audience.add(contact);
  } else if (privacyType === 'all' || privacyType === 'everyone') {
    // The user asked for everyone: contacts + group participants.
    // This is the ONLY branch that harvests group participants.
    for (const contact of contacts) audience.add(contact);
    try {
      const groups = await sock.groupFetchAllParticipating();
      for (const group of Object.values(groups || {})) {
        for (const participant of group?.participants || []) {
          const pn = normalizePn(participant?.phoneNumber || participant?.id);
          if (pn) audience.add(pn);
        }
      }
    } catch (error) {
      console.warn('[UPSTATUS] Group participant harvest failed (all-privacy audience is contacts-only):', error?.message || error);
    }
  } else {
    throw new Error('Unknown status privacy type "' + privacyType + '" — refusing to broadcast.');
  }
  console.log('[UPSTATUS] Status privacy:', privacyType, '| audience:', audience.size, `(contacts ${contacts.size}, listed ${listed.size})`);
  return { audience: [...audience], privacyType, listedCount: listed.size, contactsCount: contacts.size };
}
