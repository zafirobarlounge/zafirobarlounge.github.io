import { formatRecipeSelections } from '../../shared/operations/recipeOptions';
import * as XLSX from 'xlsx';
import { inventoryMenuRecipeStatusLabels, type InventoryMenuProduct, type InventoryMenuRecipeRow } from './inventory.domain';

export type ImportUnit = 'unit' | 'gram' | 'milliliter';
export type ImportArea = string;
export type ImportUsageType = 'consumable' | 'operational';

export interface InventoryImportArticle {
  active?: boolean;
  code: string;
  name: string;
  area: ImportArea;
  base_unit: ImportUnit;
  usage_type: ImportUsageType;
  initial_quantity: number | null;
  initial_unit_cost: number | null;
  minimum_quantity: number | null;
  target_quantity: number | null;
  notes: string;
}

export interface InventoryImportPresentation {
  active?: boolean;
  item_code: string;
  name: string;
  content_per_package: number;
  content_unit: ImportUnit;
  suggested_package_cost: number | null;
  notes: string;
}

export interface InventoryImportMenuConsumption {
  menu_item_source_key: string;
  item_code: string;
  quantity_base: number | null;
  controls_inventory?: boolean;
  unit: ImportUnit;
  control_mode: 'partial' | 'complete';
}

export interface InventoryImportOptionGroup {
  code: string;
  menu_item_source_key: string;
  name: string;
  min_selections: number;
  max_selections: number;
  sort_order: number;
  active?: boolean;
}

export interface InventoryImportOption {
  code: string;
  group_code: string;
  name: string;
  additional_price: number;
  sort_order: number;
  active?: boolean;
}

export interface InventoryImportOptionComponent {
  option_code: string;
  item_code: string;
  quantity_base: number;
  unit: ImportUnit;
  controls_inventory: boolean;
}

interface InventoryOptionSheets {
  option_groups?: InventoryImportOptionGroup[];
  menu_options?: InventoryImportOption[];
  option_consumption?: InventoryImportOptionComponent[];
}

export interface InventoryImportPayload extends InventoryOptionSheets {
  configuration_only?: true;
  articles: InventoryImportArticle[];
  presentations: InventoryImportPresentation[];
  menu_consumption: InventoryImportMenuConsumption[];
}

export interface ParsedInventoryImport {
  payload: InventoryImportPayload;
  warnings: string[];
  errors: string[];
}

export const inventoryImportHeaders = {
  Articulos: ['codigo', 'nombre', 'area', 'unidad_base', 'tipo_uso', 'existencia_inicial', 'costo_unitario_inicial', 'minimo', 'objetivo', 'observaciones', 'activo'],
  Presentaciones: ['codigo_articulo', 'presentacion', 'contenido', 'unidad', 'costo_sugerido', 'observaciones', 'activo'],
  ConsumoMenu: ['producto_menu', 'codigo_articulo', 'cantidad_base', 'unidad', 'tipo_control', 'descontar_inventario'],
  Pendientes: ['articulo_relacion', 'dato_faltante', 'motivo'],
  GruposOpciones: ['producto_menu', 'codigo_grupo', 'nombre', 'minimo', 'maximo', 'orden', 'activo'],
  OpcionesMenu: ['codigo_grupo', 'codigo_opcion', 'nombre', 'precio_adicional', 'orden', 'activo'],
  ConsumoOpciones: ['codigo_opcion', 'codigo_articulo', 'cantidad_base', 'unidad', 'descontar_inventario'],
} as const;

const units: Record<string, ImportUnit> = { unidad: 'unit', gramo: 'gram', mililitro: 'milliliter' };
const usageTypes: Record<string, ImportUsageType> = { consumible: 'consumable', consumable: 'consumable', operativo: 'operational', operational: 'operational' };
const normalizeAreaPart = (value: string) => value.trim().normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('es-CO');
function normalizeAreaSpec(value: unknown): ImportArea | null {
  const raw = text(value);
  if (!raw) return null;
  const normalized = normalizeAreaPart(raw);
  if (normalized === 'ambas' || normalized === 'both') return 'both';
  const parts = raw.split(/\s*[+,;]\s*/).map((part) => part.trim()).filter(Boolean);
  if (!parts.length) return null;
  return parts.map((part) => {
    const partKey = normalizeAreaPart(part);
    if (partKey === 'barra') return 'bar';
    if (partKey === 'cocina') return 'kitchen';
    return part;
  }).join('+');
}
const text = (value: unknown) => value == null ? '' : String(value).trim();
const key = (value: unknown) => text(value).toUpperCase();

const configurationMarker = 'ZafiroInventarioConfiguracion';
const profitabilitySheetName = 'RentabilidadMenu';

function activeState(row: Record<string, unknown>, prefix: string, errors: string[]) {
  // Preserve the payload of older files for fingerprint-based retries.
  if (!('activo' in row)) return {};
  const value = text(row.activo).toLowerCase();
  if (!value) return {};
  if (['sí', 'si', 'true', 'verdadero', '1'].includes(value)) return { active: true };
  if (['no', 'false', 'falso', '0'].includes(value)) return { active: false };
  errors.push(`${prefix}: activo debe ser Sí o No.`);
  return {};
}

function optionalNumber(value: unknown, label: string, errors: string[]) {
  if (value == null || text(value) === '') return null;
  const parsed = typeof value === 'number' ? value : Number(text(value).replace(',', '.'));
  if (!Number.isFinite(parsed)) { errors.push(`${label}: debe ser un número válido.`); return null; }
  return parsed;
}

function rows(workbook: XLSX.WorkBook, sheetName: keyof typeof inventoryImportHeaders, errors: string[]) {
  const sheet = workbook.Sheets[sheetName];
  if (!sheet) { errors.push(`Falta la hoja obligatoria ${sheetName}.`); return [] as Record<string, unknown>[]; }
  const matrix = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, defval: null, raw: true });
  const headers = (matrix[0] ?? []).map((value) => text(value));
  const expected = inventoryImportHeaders[sheetName];
  const optionalColumns = ['tipo_uso', 'activo', 'descontar_inventario'];
  const optionSheets = ['GruposOpciones', 'OpcionesMenu', 'ConsumoOpciones'];
  const missing = expected.filter((column) =>
    (optionSheets.includes(sheetName) || !optionalColumns.includes(column)) && !headers.includes(column));
  if (missing.length) errors.push(`${sheetName}: faltan columnas ${missing.join(', ')}.`);
  return matrix.slice(1).map((values) => Object.fromEntries(headers.map((header, index) => [header, values[index]])))
    .filter((row) => Object.values(row).some((value) => text(value) !== ''));
}

export function parseInventoryWorkbook(input: ArrayBuffer | Uint8Array): ParsedInventoryImport {
  const workbook = XLSX.read(input, { type: input instanceof ArrayBuffer ? 'array' : 'buffer', cellDates: false });
  if (workbook.SheetNames.length === 1 && workbook.SheetNames[0] === profitabilitySheetName) {
    return {
      payload: { articles: [], presentations: [], menu_consumption: [] },
      warnings: [],
      errors: ['RentabilidadMenu es un informe. Selecciona un Excel de configuración para importar.'],
    };
  }
  const errors: string[] = [];
  const configurationOnly = workbook.Workbook?.Names?.some((entry) => entry.Name === configurationMarker);
  const notes = (value: unknown) => configurationOnly ? String(value ?? '') : text(value);
  const warnings: string[] = [];
  const articleRows = rows(workbook, 'Articulos', errors);
  const presentationRows = rows(workbook, 'Presentaciones', errors);
  const menuRows = rows(workbook, 'ConsumoMenu', errors);
  if (!workbook.Sheets.Pendientes) warnings.push('No se encontró la hoja opcional Pendientes.');

  const articles: InventoryImportArticle[] = articleRows.map((row, index) => {
    const prefix = `Articulos fila ${index + 2}`;
    const code = key(row.codigo), name = text(row.nombre);
    const area = normalizeAreaSpec(row.area);
    const baseUnit = units[text(row.unidad_base).toLowerCase()];
    const rawUsageType = text(row.tipo_uso).toLowerCase();
    const usageType = rawUsageType ? usageTypes[rawUsageType] : 'consumable';
    const initialQuantity = optionalNumber(row.existencia_inicial, `${prefix}, existencia_inicial`, errors);
    const initialCost = optionalNumber(row.costo_unitario_inicial, `${prefix}, costo_unitario_inicial`, errors);
    const minimum = optionalNumber(row.minimo, `${prefix}, minimo`, errors);
    const target = optionalNumber(row.objetivo, `${prefix}, objetivo`, errors);
    if (!code || !name) errors.push(`${prefix}: código y nombre son obligatorios.`);
    if (!area) errors.push(`${prefix}: el área es obligatoria.`);
    if (!baseUnit) errors.push(`${prefix}: unidad inválida; usa unidad, gramo o mililitro.`);
    if (!usageType) errors.push(`${prefix}: tipo_uso inválido; usa consumible u operativo.`);
    if ([initialQuantity, initialCost, minimum, target].some((value) => value != null && value < 0)) errors.push(`${prefix}: cantidades y costos no pueden ser negativos.`);
    if (minimum != null && target != null && target < minimum) errors.push(`${prefix}: objetivo no puede ser menor que mínimo.`);
    if (configurationOnly && (initialQuantity != null || initialCost != null)) errors.push(`${prefix}: deja vacías la existencia inicial y el costo inicial en el Excel de configuración.`);
    return { code, name, area: area ?? 'both', base_unit: baseUnit ?? 'unit', usage_type: usageType ?? 'consumable', initial_quantity: initialQuantity, initial_unit_cost: initialCost, minimum_quantity: minimum, target_quantity: target, notes: notes(row.observaciones), ...activeState(row, prefix, errors) };
  });

  const costsWithoutCount = articles.filter((article) => article.initial_quantity == null && article.initial_unit_cost != null).length;
  if (costsWithoutCount) warnings.push(`${costsWithoutCount} artículo(s) tienen costo de referencia pero no existencia: no se generará ningún conteo para ellos.`);

  const articleByCode = new Map(articles.map((article) => [article.code, article]));
  const presentations: InventoryImportPresentation[] = presentationRows.map((row, index) => {
    const prefix = `Presentaciones fila ${index + 2}`;
    const itemCode = key(row.codigo_articulo), name = text(row.presentacion);
    const content = optionalNumber(row.contenido, `${prefix}, contenido`, errors);
    const unit = units[text(row.unidad).toLowerCase()];
    const cost = optionalNumber(row.costo_sugerido, `${prefix}, costo_sugerido`, errors);
    if (!itemCode || !name || content == null) errors.push(`${prefix}: código, presentación y contenido son obligatorios.`);
    if (content != null && content <= 0) errors.push(`${prefix}: contenido debe ser mayor que cero.`);
    if (cost != null && cost < 0) errors.push(`${prefix}: costo_sugerido no puede ser negativo.`);
    if (!unit) errors.push(`${prefix}: unidad inválida.`);
    const article = articleByCode.get(itemCode);
    if (article && unit && article.base_unit !== unit) errors.push(`${prefix}: ${text(row.unidad)} no coincide con la unidad base de ${itemCode}; no se hacen conversiones automáticas.`);
    return { item_code: itemCode, name, content_per_package: content ?? 0, content_unit: unit ?? 'unit', suggested_package_cost: cost, notes: notes(row.observaciones), ...activeState(row, prefix, errors) };
  });

  const menuConsumption: InventoryImportMenuConsumption[] = menuRows.map((row, index) => {
    const prefix = `ConsumoMenu fila ${index + 2}`;
    const sourceKey = text(row.producto_menu), itemCode = key(row.codigo_articulo);
    const quantity = optionalNumber(row.cantidad_base, `${prefix}, cantidad_base`, errors);
    const unit = units[text(row.unidad).toLowerCase()];
    const mode = text(row.tipo_control).toLowerCase();
    const discount = text(row.descontar_inventario).toLowerCase();
    const controlsInventory = discount !== 'no';
    if ('descontar_inventario' in row && !['sí', 'si', 'no'].includes(discount)) errors.push(`${prefix}: descontar_inventario debe ser Sí o No.`);
    if (!sourceKey || !sourceKey.includes('::')) errors.push(`${prefix}: producto_menu debe contener la clave estable exacta, no un nombre libre.`);
    if (!itemCode) errors.push(`${prefix}: el artículo es obligatorio.`);
    if (controlsInventory && quantity == null) errors.push(`${prefix}: cantidad_base es obligatoria si se descuenta inventario.`);
    if (quantity != null && quantity <= 0) errors.push(`${prefix}: cantidad_base debe ser mayor que cero.`);
    if (!unit) errors.push(`${prefix}: unidad inválida.`);
    if (mode !== 'parcial' && mode !== 'completo') errors.push(`${prefix}: tipo_control debe ser parcial o completo.`);
    const article = articleByCode.get(itemCode);
    if (article?.usage_type === 'operational') errors.push(`${prefix}: el artículo ${itemCode} es operativo y no puede asociarse al consumo del menú.`);
    if (article && unit && article.base_unit !== unit) errors.push(`${prefix}: ${text(row.unidad)} no coincide con la unidad base de ${itemCode}; tajadas, tiras, hojas y rodajas requieren conversión explícita.`);
    return { menu_item_source_key: sourceKey, item_code: itemCode, quantity_base: quantity, unit: unit ?? 'unit', control_mode: mode === 'completo' ? 'complete' : 'partial', ...('descontar_inventario' in row ? { controls_inventory: controlsInventory } : {}) };
  });

  const optionalRows = (sheet: 'GruposOpciones' | 'OpcionesMenu' | 'ConsumoOpciones') =>
    workbook.Sheets[sheet] ? rows(workbook, sheet, errors) : [];
  const optionCode = (value: unknown, label: string) => {
    const code = key(value);
    if (!/^[A-Z0-9_-]+$/.test(code)) errors.push(label + ': usa un código con letras, números, guiones o guiones bajos.');
    return code;
  };
  const order = (row: Record<string, unknown>, label: string) => {
    const value = optionalNumber(row.orden, label + ', orden', errors) ?? 0;
    if (!Number.isInteger(value) || value < 0 || value > 999999999) errors.push(label + ': orden inválido.');
    return value;
  };
  const optionGroups: InventoryImportOptionGroup[] = optionalRows('GruposOpciones').map((row, index) => {
    const label = 'GruposOpciones fila ' + (index + 2);
    const sourceKey = text(row.producto_menu);
    const name = text(row.nombre);
    const min = optionalNumber(row.minimo, label + ', minimo', errors);
    const max = optionalNumber(row.maximo, label + ', maximo', errors);
    if (!sourceKey.includes('::') || !name) errors.push(label + ': se requiere la clave estable del producto y el nombre del grupo.');
    if (min == null || max == null || !Number.isInteger(min) || !Number.isInteger(max) || min < 0 || max < Math.max(1, min) || max > 999999999) {
      errors.push(label + ': mínimo o máximo inválido.');
    }
    return { code: optionCode(row.codigo_grupo, label), menu_item_source_key: sourceKey, name,
      min_selections: min ?? 0, max_selections: max ?? 1, sort_order: order(row, label), ...activeState(row, label, errors) };
  });
  const menuOptions: InventoryImportOption[] = optionalRows('OpcionesMenu').map((row, index) => {
    const label = 'OpcionesMenu fila ' + (index + 2);
    const name = text(row.nombre);
    const price = optionalNumber(row.precio_adicional, label + ', precio_adicional', errors) ?? 0;
    if (!name) errors.push(label + ': se requiere el nombre de la opción.');
    if (price < 0 || price > 999999999999 || !Number.isInteger(price)) errors.push(label + ': precio adicional inválido.');
    return { code: optionCode(row.codigo_opcion, label), group_code: optionCode(row.codigo_grupo, label), name,
      additional_price: price, sort_order: order(row, label), ...activeState(row, label, errors) };
  });
  const optionConsumption: InventoryImportOptionComponent[] = optionalRows('ConsumoOpciones').map((row, index) => {
    const label = 'ConsumoOpciones fila ' + (index + 2);
    const itemCode = key(row.codigo_articulo);
    const quantity = optionalNumber(row.cantidad_base, label + ', cantidad_base', errors) ?? 0;
    const unit = units[text(row.unidad).toLowerCase()];
    const discount = text(row.descontar_inventario).toLowerCase();
    const article = articleByCode.get(itemCode);
    if (!itemCode || !unit || quantity <= 0 || Number(quantity.toFixed(3)) !== quantity) errors.push(label + ': artículo, unidad o cantidad base inválida.');
    if (!['sí', 'si', 'no'].includes(discount)) errors.push(label + ': descontar_inventario debe ser Sí o No.');
    if (article && (article.usage_type !== 'consumable' || article.base_unit !== unit)) errors.push(label + ': el artículo debe ser consumible y usar su unidad base.');
    return { option_code: optionCode(row.codigo_opcion, label), item_code: itemCode, quantity_base: quantity,
      unit: unit ?? 'unit', controls_inventory: discount !== 'no' };
  });

  const duplicates = <T>(values: T[], makeKey: (value: T) => string, label: string) => {
    const seen = new Set<string>();
    values.forEach((value) => { const valueKey = makeKey(value).toLocaleLowerCase(); if (seen.has(valueKey)) errors.push(`${label} duplicado: ${makeKey(value)}.`); seen.add(valueKey); });
  };
  duplicates(articles, (row) => row.code, 'Código de artículo');
  duplicates(presentations, (row) => `${row.item_code} / ${row.name}`, 'Presentación');
  duplicates(menuConsumption, (row) => `${row.menu_item_source_key} / ${row.item_code}`, 'Asociación de menú');

  duplicates(optionGroups, (row) => row.code, 'Código de grupo');
  duplicates(menuOptions, (row) => row.code, 'Código de opción');
  duplicates(optionConsumption, (row) => row.option_code + ' / ' + row.item_code, 'Componente de opción');

  const payload: InventoryImportPayload = {
    ...(configurationOnly ? { configuration_only: true } : {}), articles, presentations, menu_consumption: menuConsumption,
    ...(optionGroups.length ? { option_groups: optionGroups } : {}),
    ...(menuOptions.length ? { menu_options: menuOptions } : {}),
    ...(optionConsumption.length ? { option_consumption: optionConsumption } : {}),
  };
  return { payload, warnings: [...new Set(warnings)], errors: [...new Set(errors)] };
}

export function createInventoryTemplateWorkbook() {
  const workbook = XLSX.utils.book_new();
  (Object.keys(inventoryImportHeaders) as Array<keyof typeof inventoryImportHeaders>).forEach((name) => {
    const sheet = XLSX.utils.aoa_to_sheet([[...inventoryImportHeaders[name]]]);
    sheet['!cols'] = inventoryImportHeaders[name].map(() => ({ wch: 24 }));
    XLSX.utils.book_append_sheet(workbook, sheet, name);
  });
  return workbook;
}

type ConfigurationArticle = Omit<InventoryImportArticle, 'area' | 'initial_quantity' | 'initial_unit_cost' | 'active'> & {
  areas: string[];
  precision_scale: number;
  active: boolean;
};

export interface InventoryConfiguration extends InventoryOptionSheets {
  custom_areas: { code: string; name: string; active: boolean }[];
  articles: ConfigurationArticle[];
  presentations: (InventoryImportPresentation & { active: boolean; matching_names: number })[];
  recipes: {
    menu_item_source_key: string;
    control_mode: string | null;
    components: { item_code: string; quantity_base: number | null; controls_inventory: boolean }[];
  }[];
}

export function createInventoryConfigurationWorkbook(config: InventoryConfiguration) {
  const book = createInventoryTemplateWorkbook();
  book.Workbook = { Names: [{ Name: configurationMarker, Ref: 'Articulos!$A$1' }] };
  const append = (sheet: keyof typeof inventoryImportHeaders, values: (string | number | null)[]) =>
    XLSX.utils.sheet_add_aoa(book.Sheets[sheet], [values], { origin: -1 });
  const labels: Record<ImportUnit, string> = { unit: 'unidad', gram: 'gramo', milliliter: 'mililitro' };
  for (const area of config.custom_areas) {
    append('Pendientes', [area.code, area.name,
      `Área ${area.active ? 'activa' : 'inactiva'}. El importador reconoce áreas existentes y no crea su definición.`]);
  }
  const articles = new Map<string, ConfigurationArticle>();
  for (const item of config.articles) {
    if (!item.areas.length || !/^[A-Z0-9_]+$/.test(item.code) || item.name !== item.name.trim()) {
      append('Pendientes', [item.name, item.code, 'Artículo con área, código o nombre incompatible con el importador.']);
      continue;
    }
    articles.set(item.code, item);
    append('Articulos', [item.code, item.name, item.areas.join('+'), labels[item.base_unit],
      item.usage_type === 'operational' ? 'operativo' : 'consumible', null, null,
      item.minimum_quantity, item.target_quantity, item.notes, item.active ? 'Sí' : 'No']);
    if (item.precision_scale !== (item.base_unit === 'unit' ? 0 : 3)) {
      append('Pendientes', [item.code, 'Precisión', `El artículo tiene ${item.precision_scale} decimales de precisión. El formato no incluye este ajuste.`]);
    }
  }
  for (const p of config.presentations) {
    const item = articles.get(p.item_code);
    if (!item || item.base_unit !== p.content_unit || p.matching_names > 1 || p.name !== p.name.trim()) {
      append('Pendientes', [p.item_code, p.name, 'Presentación con artículo, unidad o nombre incompatible o ambiguo.']);
      continue;
    }
    append('Presentaciones', [p.item_code, p.name, p.content_per_package, labels[p.content_unit],
      p.suggested_package_cost, p.notes, p.active ? 'Sí' : 'No']);
  }
  for (const recipe of config.recipes) {
    const product = recipe.menu_item_source_key;
    const reasons: string[] = [];
    if (!product.includes('::') || product !== product.trim()) reasons.push('la clave de menú no es compatible');
    if (!recipe.components.length) reasons.push('no tiene componentes activos');
    if (reasons.length) {
      append('Pendientes', [product, 'Receta', `Receta omitida: ${reasons.join(', ')}.`]);
      continue;
    }
    const rows: (string | number | null)[][] = [];
    for (const c of recipe.components) {
      const item = articles.get(c.item_code);
      if (!item || item.usage_type !== 'consumable' || !item.areas.some((area) => area === 'bar' || area === 'kitchen')) {
        append('Pendientes', [product, c.item_code, 'Receta omitida. El artículo no se puede importar como consumible de Barra o Cocina.']);
      } else {
        rows.push([product, c.item_code, c.quantity_base, labels[item.base_unit], recipe.control_mode === 'complete' ? 'completo' : 'parcial', c.controls_inventory ? 'Sí' : 'No']);
      }
    }
    if (rows.length === recipe.components.length) {
      for (const row of rows) append('ConsumoMenu', row);
    }
  }
  const exportedGroups = new Set<string>();
  for (const group of config.option_groups ?? []) {
    if (!group.menu_item_source_key.includes('::')) {
      append('Pendientes', [group.code, group.menu_item_source_key, 'La clave de producto del grupo es incompatible con la importación.']);
      continue;
    }
    exportedGroups.add(group.code);
    append('GruposOpciones', [group.menu_item_source_key, group.code, group.name, group.min_selections,
      group.max_selections, group.sort_order, group.active ? 'Sí' : 'No']);
  }
  const exportedOptions = new Set<string>();
  for (const option of config.menu_options ?? []) {
    if (!exportedGroups.has(option.group_code)) continue;
    exportedOptions.add(option.code);
    append('OpcionesMenu', [option.group_code, option.code, option.name, option.additional_price,
      option.sort_order, option.active ? 'Sí' : 'No']);
  }
  for (const component of config.option_consumption ?? []) {
    if (!exportedOptions.has(component.option_code)) continue;
    const item = articles.get(component.item_code);
    if (!item || item.usage_type !== 'consumable' || !item.areas.some((area) => area === 'bar' || area === 'kitchen')) {
      append('Pendientes', [component.option_code, component.item_code, 'Componente de opción omitido. El artículo debe ser consumible de Barra o Cocina.']);
      continue;
    }
    append('ConsumoOpciones', [component.option_code, component.item_code, component.quantity_base,
      labels[component.unit], component.controls_inventory ? 'Sí' : 'No']);
  }
  return book;
}

type MenuProfitabilityRow = InventoryMenuRecipeRow & InventoryMenuProduct & { preparation_area: string };

export function createInventoryExportWorkbook(
  configuration: InventoryConfiguration | null,
  profitability: MenuProfitabilityRow[] | null,
) {
  if (!configuration && !profitability) throw new Error('Selecciona al menos una opción de exportación.');
  const workbook = configuration ? createInventoryConfigurationWorkbook(configuration) : XLSX.utils.book_new();
  if (profitability === null) return workbook;

  const headers = [
    'Producto', 'Categoría', 'Área de preparación', 'Visible', 'Disponible', 'Estado de la receta',
    'Estado del costo', 'Origen del costo', 'Costo vigente', 'Precio de venta', 'Utilidad bruta', 'Margen bruto (%)', 'Opciones seleccionadas',
  ];
  const costStatusLabels = { complete: 'Completo', partial: 'Parcial', pending: 'Pendiente' };
  const rows = profitability.map((row) => [
    row.name, row.tipo, row.preparation_area, row.visible ? 'Sí' : 'No', row.disponible ? 'Sí' : 'No',
    inventoryMenuRecipeStatusLabels[row.status], costStatusLabels[row.cost_status],
    row.calculated_cost == null ? 'Desconocido' : 'Última compra real',
    row.calculated_cost, row.price, row.gross_profit, row.estimated_margin == null ? null : row.estimated_margin / 100,
    row.selections ? formatRecipeSelections(row.selections) || 'Sin opciones seleccionadas' : null,
  ]);
  const sheet = XLSX.utils.aoa_to_sheet([headers, ...rows]);
  sheet['!cols'] = [34, 20, 24, 12, 14, 23, 20, 24, 20, 20, 40, 32, 42].map((wch) => ({ wch }));
  sheet['!autofilter'] = { ref: `A1:M${rows.length + 1}` };

  const cop = '"COP " #,##0.00';
  for (const [index, row] of profitability.entries()) {
    const number = index + 2;
    const estimate = row.cost_status === 'partial' ? '" (estimación parcial)"' : '';
    const formats = { I: cop, J: cop, K: cop + estimate, L: '0.0%' + estimate };
    for (const [column, format] of Object.entries(formats)) {
      const cell = sheet[`${column}${number}`];
      if (cell?.t === 'n') cell.z = format;
    }
  }
  XLSX.utils.book_append_sheet(workbook, sheet, profitabilitySheetName);
  return workbook;
}

export async function inventoryImportFingerprint(buffer: ArrayBuffer) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', buffer));
  return [...bytes].map((value) => value.toString(16).padStart(2, '0')).join('');
}
