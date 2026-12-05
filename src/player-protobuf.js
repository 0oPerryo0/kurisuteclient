// Reviewed HotUpdate.dll declarations from the version-7 schema report:
// ProtobufMsg.InitGameDataSc = 101, InitGameDataSCMsg.{Level=2, Nickname=4, Energy=7}
// ProtobufMsg.UpdateEnergySC = 1022, UpdateEnergySCMsg.Energy = 1.
// StartGameLevelSC (3003), StartEventStageSC (3033), StartTowerStageSC (3053): Energy = 1.
// Only these response paths are candidates. Do not traverse roles, friends or balances.
function summarizePlayerProtobuf(bytes, onPlayer, includeNickname = false) {
  if (bytes.byteLength > 512 * 1024) return null;
  const scan = (start, end) => {
    let at = start;
    const fields = [];
    const smallVarint = () => {
      let value = 0, mul = 1;
      for (let i = 0; i < 5; i++) {
        if (at >= end) throw new Error('Truncated');
        const byte = bytes[at++];
        value += (byte & 127) * mul;
        if (!(byte & 128)) {
          if (value > 0xffffffff) throw new Error('Overflow');
          return value;
        }
        mul *= 128;
      }
      throw new Error('Overflow');
    };
    while (at < end) {
      if (fields.length >= 8192) throw new Error('Field limit');
      const tag = smallVarint(), number = Math.floor(tag / 8), wireType = tag & 7;
      if (!number || number > 0x1fffffff) throw new Error('Invalid field');
      let fieldStart = at;
      if (wireType === 0) {
        for (let i = 0; ; i++) {
          if (at >= end || i >= 10) throw new Error('Invalid scalar');
          const byte = bytes[at++];
          if (i === 9 && byte > 1) throw new Error('Scalar overflow');
          if (!(byte & 128)) break;
        }
      } else if (wireType === 1) at += 8;
      else if (wireType === 5) at += 4;
      else if (wireType === 2) { const size = smallVarint(); fieldStart = at; at += size; }
      else throw new Error('Unsupported wire type');
      if (at > end) throw new Error('Truncated');
      // Offsets remain local; never include them or body slices in the returned report.
      fields.push({ number, wireType, start: fieldStart, end: at });
    }
    return fields;
  };
  const integer = (field) => {
    if (field.wireType !== 0 || field.end - field.start > 5) return null;
    let value = 0, mul = 1;
    for (let at = field.start; at < field.end; at++) {
      value += (bytes[at] & 127) * mul;
      mul *= 128;
    }
    return value <= 0x7fffffff ? value : null;
  };
  try {
    const envelope = scan(0, bytes.length);
    let idCount = 0, codeCount = 0, payload = null, payloadCount = 0;
    for (let i = 0; i < envelope.length; i++) {
      const field = envelope[i], n = field.number;
      if (n === 1) { if (++idCount > 1 || field.wireType !== 0) return null; }
      // Never interpret login replies (including IDs/tokens), error replies, or mixed payloads.
      else if (n === 5) { if (++codeCount > 1 || integer(field) !== 0) return null; }
      else if (n === 2 || n === 3 || n === 4) { if (field.wireType !== 2) return null; }
      else if (n >= 10) { if (++payloadCount > 1 || field.wireType !== 2) return null; payload = field; }
    }
    if (idCount !== 1 || payloadCount !== 1) return null;
    const initial = payload.number === 101;
    const energyMessages = { 1022: 'UpdateEnergySC', 3003: 'StartGameLevelSC',
      3033: 'StartEventStageSC', 3053: 'StartTowerStageSC' };
    if (!initial && !energyMessages[payload.number]) return null;
    const message = initial ? 'InitGameDataSCMsg' : energyMessages[payload.number] + 'Msg';
    const path = initial ? '$.InitGameDataSc' : '$.' + energyMessages[payload.number];
    const wanted = initial ? [
      { number: 2, name: 'Level', category: 'level', type: 'int32' },
      { number: 4, name: 'Nickname', category: 'accountName', type: 'string' },
      { number: 7, name: 'Energy', category: 'stamina', type: 'int32' },
    ] : [{ number: 1, name: 'Energy', category: 'stamina', type: 'int32' }];
    const members = scan(payload.start, payload.end);
    const candidates = [];
    const player = { initial, envelopeField: payload.number };
    let nameField = null;
    for (let t = 0; t < wanted.length; t++) {
      const target = wanted[t], expectedWire = target.type === 'string' ? 2 : 0;
      let match = null;
      for (let m = 0; m < members.length; m++) {
        const field = members[m];
        if (field.number !== target.number) continue;
        if (match || field.wireType !== expectedWire) return null;
        match = field;
      }
      if (target.number === 4) nameField = match;
      const candidate = { path: path + '.' + target.name, category: target.category,
        type: target.type, fieldNumber: target.number, present: !!match };
      if (target.type === 'string' || !match) candidate.valueOmitted = true;
      else {
        const value = integer(match);
        if (value === null) return null;
        candidate.sample = value;
        player[target.category === 'level' ? 'level' : 'stamina'] = value;
      }
      candidates.push(candidate);
    }
    // Only the opt-in live reader uses this callback. Diagnostics never receive a name.
    if (typeof onPlayer === 'function') {
      if (includeNickname && initial && nameField && nameField.end - nameField.start <= 256) {
        try {
          const dec = summarizePlayerProtobuf._dec || (summarizePlayerProtobuf._dec = new TextDecoder('utf-8', { fatal: true }));
          player.nickname = dec.decode(bytes.subarray(nameField.start, nameField.end))
            .replace(/[\x00-\x1f\x7f]/g, '').trim().slice(0, 48);
        } catch { /* Invalid nickname text is not shared. */ }
      }
      onPlayer(player);
    }
    return { format: 'protobuf-player-candidate', fields: candidates.map(({ path, type, fieldNumber, present }) =>
      ({ path, type, fieldNumber, present })), candidates,
      protobufPlayer: { message, envelopeField: payload.number, mappingVersion: 1,
        schemaSource: 'Reviewed HotUpdate.dll declarations in diagnostic version 7', verifiedAgainstGameDisplay: false },
      note: 'Only schema-mapped player level, nickname presence and energy. Nickname values, IDs, tokens and other fields are not decoded. Missing fields are not sampled or assumed zero. Compare numeric samples with the game display; Energy as stamina is not yet visually verified.' };
  } catch { return null; }
}

module.exports = { summarizePlayerProtobuf };
