export function readWindowEnvRules(rules) {
  if (!rules || typeof rules.namePattern !== 'string' || !rules.namePattern
    || !['nameMaxLength', 'valueMaxLength', 'maxEntries'].every(key => Number.isSafeInteger(rules[key]) && rules[key] >= 0)
    || !['reservedPrefixes', 'reservedNames'].every(key => Array.isArray(rules[key]) && rules[key].every(value => typeof value === 'string' && value.length > 0))) {
    throw Error('环境变量的规矩读不完整。');
  }
  try { new RegExp(rules.namePattern); } catch { throw Error('环境变量的名字格式读不出来。'); }
  return rules;
}

export function validateWindowEnvRows(rows, rules) {
  const pattern = new RegExp(rules.namePattern);
  const errors = rows.map(({ name, value }) => {
    if (!name) return '请填环境变量的名字。';
    if (name.length > rules.nameMaxLength) return `名字最多 ${rules.nameMaxLength} 个字符。`;
    if (!pattern.test(name)) return '名字格式不合规，请按后台允许的格式填写。';
    if (rules.reservedNames.includes(name) || rules.reservedPrefixes.some(prefix => name.startsWith(prefix))) return `${name} 是 Pitapat 自己要用的名字，不能填。`;
    if (rows.filter(row => row.name === name).length > 1) return `${name} 重名了，每个名字只能填一项。`;
    if (value.length > rules.valueMaxLength) return `值最多 ${rules.valueMaxLength} 个字符。`;
    return '';
  });
  const error = rows.length > rules.maxEntries ? `环境变量最多 ${rules.maxEntries} 项，请删除多出的项。` : '';
  return { errors, error, valid: !error && errors.every(message => !message) };
}
