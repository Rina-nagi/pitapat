export function modelSuppliers(models) {
  const groups = new Map();
  for (const model of models) {
    if (!model.supplier) continue;
    if (!groups.has(model.supplier)) groups.set(model.supplier, {
      id: model.supplier,
      name: model.supplier === 'auto' ? '自动路由' : model.supplierName ?? model.supplier,
      models: [],
    });
    groups.get(model.supplier).models.push(model);
  }
  return [...groups.values()];
}
