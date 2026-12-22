/**
 * Normalização de telefone para o WhatsApp.
 *
 * Número brasileiro pode vir com ou sem 55 e com ou sem o 9º dígito. Contas
 * antigas continuam registradas sem o 9, então devolvemos as duas grafias e
 * quem decide é a consulta ao WhatsApp.
 */
const BR_NATIONAL = /^[1-9][1-9](9\d{8}|[2-9]\d{7})$/;

/** @returns {{digits: string, variants: string[]} | null} null = número inválido */
function parsePhone(input) {
  let raw = String(input ?? '').trim();
  if (raw.includes('@')) {
    if (!raw.endsWith('@s.whatsapp.net')) return null; // grupo, lista ou LID
    raw = `+${raw.split('@')[0].split(':')[0]}`;
  }
  let digits = raw.replace(/\D/g, '');
  let international = raw.startsWith('+');
  if (!international && digits.startsWith('00')) {
    international = true;
    digits = digits.slice(2);
  }
  if (!international) {
    digits = digits.replace(/^0+/, '');
    if (BR_NATIONAL.test(digits)) digits = `55${digits}`;
  }
  if (digits.length < 8 || digits.length > 15) return null;

  const variants = [digits];
  if (digits.startsWith('55')) {
    const ddd = digits.slice(2, 4);
    const local = digits.slice(4);
    // Só celular (6 a 9): tirar o 9 de outro número cairia num fixo alheio
    if (/^9[6-9]\d{7}$/.test(local)) variants.push(`55${ddd}${local.slice(1)}`);
    else if (/^[6-9]\d{7}$/.test(local)) variants.push(`55${ddd}9${local}`);
  }
  return { digits, variants };
}

/** Dígitos do número a partir de um JID ("5511...:12@s.whatsapp.net"). */
function phoneFromJid(jid) {
  if (typeof jid !== 'string' || !jid.endsWith('@s.whatsapp.net')) return null;
  return jid.split('@')[0].split(':')[0] || null;
}

module.exports = { parsePhone, phoneFromJid };
