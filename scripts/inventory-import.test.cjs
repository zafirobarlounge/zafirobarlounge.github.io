const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const XLSX = require('xlsx');

const { parseInventoryWorkbook, createInventoryTemplateWorkbook, createInventoryExportWorkbook, buildInventoryMenuRecipeRows, recipeSelectionIsValid, recipeAdditionalPrice } = require('./inventory-workbook-test-helper.cjs');
const headers = {
  Articulos: ['codigo','nombre','area','unidad_base','existencia_inicial','costo_unitario_inicial','minimo','objetivo','observaciones'],
  Presentaciones: ['codigo_articulo','presentacion','contenido','unidad','costo_sugerido','observaciones'],
  ConsumoMenu: ['producto_menu','codigo_articulo','cantidad_base','unidad','tipo_control'],
};

const workbookBuffer = (sheets) => {
  const workbook = XLSX.utils.book_new();
  Object.entries(sheets).forEach(([name, rows]) => XLSX.utils.book_append_sheet(workbook, rows.length ? XLSX.utils.json_to_sheet(rows) : XLSX.utils.aoa_to_sheet([headers[name]]), name));
  if (!sheets.Pendientes) XLSX.utils.book_append_sheet(workbook, XLSX.utils.aoa_to_sheet([['articulo_relacion','dato_faltante','motivo']]), 'Pendientes');
  return XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' });
};

test('exporta la configuración, la rentabilidad o ambas sin cambiar el contenido que se importa', () => {
  const config = {
    custom_areas: [],
    articles: [{ code:'PAN', name:'Pan', areas:['kitchen'], base_unit:'unit', usage_type:'consumable', precision_scale:0, minimum_quantity:1, target_quantity:null, notes:'', active:true }],
    presentations: [],
    recipes: [],
  };
  const serialize = (book) => XLSX.write(book, { type:'buffer', bookType:'xlsx' });
  const configOnly = createInventoryExportWorkbook(config, null);
  const configSheets = ['Articulos','Presentaciones','ConsumoMenu','Pendientes','GruposOpciones','OpcionesMenu','ConsumoOpciones'];
  assert.deepEqual(Array.from(configOnly.SheetNames), configSheets);
  const parsedConfig = parseInventoryWorkbook(serialize(configOnly));
  assert.equal(parsedConfig.errors.length, 0);
  assert.equal(parsedConfig.payload.articles[0].code, 'PAN');
  assert.equal(parsedConfig.payload.configuration_only, true);

  const reportOnly = createInventoryExportWorkbook(null, []);
  assert.deepEqual(Array.from(reportOnly.SheetNames), ['RentabilidadMenu']);
  assert.match(parseInventoryWorkbook(serialize(reportOnly)).errors[0], /es un informe/);
  assert.throws(() => createInventoryExportWorkbook(null, null), /al menos una/);

  const combined = createInventoryExportWorkbook(config, []);
  assert.deepEqual(Array.from(combined.SheetNames), [...configSheets,'RentabilidadMenu']);
  XLSX.utils.sheet_add_aoa(combined.Sheets.RentabilidadMenu, [['Pan', 'Comida', 'Cocina', 'Sí', 'Sí', null, null, null, 90000, 99000]], { origin:'A2' });
  assert.deepEqual(JSON.parse(JSON.stringify(parseInventoryWorkbook(serialize(combined)))), JSON.parse(JSON.stringify(parsedConfig)));
});

test('RentabilidadMenu usa los cálculos de Consumo del menú, conserva precisión y distingue costos incompletos', () => {
  const products = [
    ['margarita','Margarita',22000,true,true],
    ['parcial','Margarita parcial',22000,false,true],
    ['pendiente','Sin compras',18000,true,false],
    ['descriptivo','Solo descriptiva',18000,true,true],
    ['sin-receta','Sin receta',1000,false,false],
    ['sin-precio','Sin precio',null,true,true],
    ['sin-cobro','Cortesía',0,true,true],
    ['costo-cero','Costo conocido en cero',20000,true,true],
  ].map(([source_key,name,price,visible,disponible]) => ({ source_key,name,price,visible,disponible,tipo:'Bebida',preparation_area:'Barra' }));
  const recipes = [
    ['margarita',1,10000,true], ['margarita',30,2993,false], ['margarita',2,10,true,false],
    ['parcial',1,12993.123456,true], ['parcial',null,null,false], ['parcial',5,null,false],
    ['pendiente',4,null,true], ['descriptivo',null,null,false], ['sin-precio',1,12,true],
    ['sin-cobro',1,1234.56,true], ['costo-cero',1,0,true],
  ].map(([menu_item_source_key,quantity_base,tracked_component_cost,controls_inventory,active = true], index) => ({
    menu_item_source_key, quantity_base, tracked_component_cost, controls_inventory, active, item_id:String(index),
  }));
  const menuRows = buildInventoryMenuRecipeRows(products, recipes, []);
  const workbook = createInventoryExportWorkbook(null, menuRows);
  const stored = XLSX.read(XLSX.write(workbook, { type:'buffer', bookType:'xlsx' }), { cellNF:true, cellStyles:true });
  const sheet = stored.Sheets.RentabilidadMenu;
  const values = XLSX.utils.sheet_to_json(sheet);
  assert.equal(values.length, products.length);
  assert.equal(sheet['!autofilter'].ref, 'A1:M9');
  assert.equal(sheet['!cols'].length, 13);
  for (const [index, row] of menuRows.entries()) {
    const excel = values[index];
    assert.equal(excel.Producto, row.name);
    assert.equal(excel['Costo vigente'] ?? null, row.calculated_cost);
    assert.equal(excel['Utilidad bruta'] ?? null, row.gross_profit);
    assert.equal(excel['Margen bruto (%)'] ?? null, row.estimated_margin == null ? null : row.estimated_margin / 100);
  }
  assert.equal(values[0]['Estado del costo'], 'Completo');
  assert.equal(values[0]['Origen del costo'], 'Última compra real');
  assert.equal(values[0]['Costo vigente'], 12993);
  assert.equal(values[0]['Utilidad bruta'], 9007);
  assert.equal(sheet.I2.t, 'n');
  assert.match(sheet.I2.z, /COP/);
  assert.equal(sheet.L2.w, '40.9%');
  assert.equal(values[1].Visible, 'No');
  assert.equal(values[1].Disponible, 'Sí');
  assert.equal(values[1]['Área de preparación'], 'Barra');
  assert.equal(values[1]['Categoría'], 'Bebida');
  assert.equal(values[1]['Costo vigente'], 12993.123456);
  assert.equal(values[1]['Estado del costo'], 'Parcial');
  assert.match(sheet.K3.w, /estimación parcial/);
  assert.match(sheet.L3.w, /estimación parcial/);
  for (const row of values.slice(2,5)) {
    assert.equal(row['Estado del costo'], 'Pendiente');
    assert.equal(row['Origen del costo'], 'Desconocido');
    assert.equal(row['Costo vigente'], undefined);
    assert.equal(row['Utilidad bruta'], undefined);
    assert.equal(row['Margen bruto (%)'], undefined);
  }
  assert.equal(values[5]['Utilidad bruta'], undefined);
  assert.equal(values[6]['Utilidad bruta'], -1234.56);
  assert.equal(values[6]['Margen bruto (%)'], undefined);
  assert.equal(values[7]['Costo vigente'], 0);
  assert.equal(values[7]['Margen bruto (%)'], 1);
});

test('plantilla incluye las hojas de opciones y conserva los encabezados existentes', () => {
  const workbook = createInventoryTemplateWorkbook();
  assert.deepEqual(Array.from(workbook.SheetNames), ['Articulos','Presentaciones','ConsumoMenu','Pendientes','GruposOpciones','OpcionesMenu','ConsumoOpciones']);
  assert.deepEqual(Array.from(XLSX.utils.sheet_to_json(workbook.Sheets.Articulos, { header: 1 })[0]), ['codigo','nombre','area','unidad_base','tipo_uso','existencia_inicial','costo_unitario_inicial','minimo','objetivo','observaciones','activo']);
  assert.deepEqual(Array.from(XLSX.utils.sheet_to_json(workbook.Sheets.ConsumoMenu, { header: 1 })[0]), [...headers.ConsumoMenu, 'descontar_inventario']);
});

test('lee varias hojas, omite filas vacías y conserva vacío como null', () => {
  const buffer = workbookBuffer({
    Articulos: [{ codigo:'PAN',nombre:'Pan',area:'cocina',unidad_base:'unidad',existencia_inicial:'',costo_unitario_inicial:'',minimo:'',objetivo:'',observaciones:'' }, {}],
    Presentaciones: [{codigo_articulo:'PAN',presentacion:'Paquete x4',contenido:4,unidad:'unidad',costo_sugerido:'',observaciones:''},{codigo_articulo:'PAN',presentacion:'Paquete x6',contenido:6,unidad:'unidad',costo_sugerido:7000,observaciones:''}],
    ConsumoMenu: [{producto_menu:'comida::pan::1',codigo_articulo:'PAN',cantidad_base:1,unidad:'unidad',tipo_control:'parcial'}],
  });
  const parsed = parseInventoryWorkbook(buffer);
  assert.deepEqual(Array.from(parsed.errors), []);
  assert.equal(parsed.payload.articles.length, 1);
  assert.equal(parsed.payload.articles[0].initial_quantity, null);
  assert.equal(parsed.payload.articles[0].initial_unit_cost, null);
  assert.equal(parsed.payload.articles[0].usage_type, 'consumable');
  assert.equal(parsed.payload.presentations.length, 2);
  assert.equal(parsed.payload.presentations[0].suggested_package_cost, null);
  assert.equal(parsed.payload.menu_consumption[0].controls_inventory ?? true, true);
});

test('valida cantidades y valores de descuento para componentes de artículos ya existentes', () => {
  const row = { producto_menu:'comida::pan::1',codigo_articulo:'PAN',cantidad_base:2,unidad:'unidad',tipo_control:'parcial' };
  const parse = (value) => parseInventoryWorkbook(workbookBuffer({ Articulos: [], Presentaciones: [], ConsumoMenu: [value] }));
  for (const [discount, quantity, controls] of [['Sí',2,true],['No',2,false],['No',null,false]]) {
    const parsed = parse({ ...row, descontar_inventario: discount, cantidad_base: quantity });
    assert.deepEqual(Array.from(parsed.errors), []);
    assert.equal(parsed.payload.menu_consumption[0].controls_inventory, controls);
    assert.equal(parsed.payload.menu_consumption[0].quantity_base, quantity);
  }
  assert.ok(parse({ ...row, descontar_inventario:'Sí', cantidad_base:null }).errors.some((error) => error.includes('obligatoria')));
  assert.ok(parse({ ...row, descontar_inventario:'No', cantidad_base:0 }).errors.some((error) => error.includes('mayor que cero')));
  assert.ok(parse({ ...row, descontar_inventario:'A veces' }).errors.some((error) => error.includes('Sí o No')));
});

test('normaliza tipos de uso y rechaza operativos en recetas', () => {
  const buffer = workbookBuffer({
    Articulos: [
      {codigo:'PAN',nombre:'Pan',area:'cocina',unidad_base:'unidad',tipo_uso:'consumible'},
      {codigo:'CUCHARA',nombre:'Cuchara',area:'cocina',unidad_base:'unidad',tipo_uso:'operational'},
    ],
    Presentaciones: [],
    ConsumoMenu: [{producto_menu:'comida::prueba::1',codigo_articulo:'CUCHARA',cantidad_base:1,unidad:'unidad',tipo_control:'parcial'}],
  });
  const parsed = parseInventoryWorkbook(buffer);
  assert.equal(parsed.payload.articles[0].usage_type, 'consumable');
  assert.equal(parsed.payload.articles[1].usage_type, 'operational');
  assert.ok(parsed.errors.some((value) => value.includes('operativo')));
});

test('detecta duplicados, claves libres y conversiones incompatibles', () => {
  const buffer = workbookBuffer({
    Articulos: [{codigo:'QUESO',nombre:'Queso',area:'cocina',unidad_base:'gramo',existencia_inicial:'',costo_unitario_inicial:'',minimo:'',objetivo:'',observaciones:''},{codigo:'QUESO',nombre:'Queso repetido',area:'cocina',unidad_base:'gramo',existencia_inicial:'',costo_unitario_inicial:'',minimo:'',objetivo:'',observaciones:''}],
    Presentaciones: [{codigo_articulo:'QUESO',presentacion:'Paquete',contenido:2,unidad:'unidad',costo_sugerido:'',observaciones:''}],
    ConsumoMenu: [{producto_menu:'Nombre inseguro',codigo_articulo:'QUESO',cantidad_base:2,unidad:'unidad',tipo_control:'parcial'}],
  });
  const parsed = parseInventoryWorkbook(buffer);
  assert.ok(parsed.errors.some((value) => value.includes('Código de artículo duplicado')));
  assert.ok(parsed.errors.some((value) => value.includes('no se hacen conversiones automáticas')));
  assert.ok(parsed.errors.some((value) => value.includes('clave estable exacta')));
  assert.ok(parsed.errors.some((value) => value.includes('tajadas, tiras')));
});

test('rechaza tajada y tira cuando la unidad base es gramo', () => {
  const buffer = workbookBuffer({
    Articulos: [
      {codigo:'QUESO',nombre:'Queso',area:'cocina',unidad_base:'gramo',existencia_inicial:'',costo_unitario_inicial:'',minimo:'',objetivo:'',observaciones:''},
      {codigo:'TOCINETA',nombre:'Tocineta',area:'cocina',unidad_base:'gramo',existencia_inicial:'',costo_unitario_inicial:'',minimo:'',objetivo:'',observaciones:''},
    ],
    Presentaciones: [],
    ConsumoMenu: [
      {producto_menu:'comida::hamburguesa::1',codigo_articulo:'QUESO',cantidad_base:2,unidad:'tajada',tipo_control:'parcial'},
      {producto_menu:'comida::hamburguesa::1',codigo_articulo:'TOCINETA',cantidad_base:2,unidad:'tira',tipo_control:'parcial'},
    ],
  });
  const parsed = parseInventoryWorkbook(buffer);
  assert.ok(parsed.errors.filter((value) => value.includes('unidad inválida')).length >= 2);
});

test('archivo inicial real conserva cantidades vacías y conteos esperados', () => {
  const parsed = parseInventoryWorkbook(readFileSync('data/zafiro-inventory-initial.xlsx'));
  assert.deepEqual(Array.from(parsed.errors), []);
  assert.equal(parsed.payload.articles.length, 57);
  assert.equal(parsed.payload.presentations.length, 49);
  assert.equal(parsed.payload.menu_consumption.length, 38);
  assert.equal(parsed.payload.articles.filter((row) => row.initial_quantity != null).length, 0);
  const book = XLSX.readFile('data/zafiro-inventory-initial.xlsx');
  assert.deepEqual(Array.from(book.SheetNames), ['Articulos','Presentaciones','ConsumoMenu','Pendientes']);
  assert.equal(XLSX.utils.sheet_to_json(book.Sheets.Pendientes).length, 14);
});

test('existencia cero explícita sí representa un conteo inicial', () => {
  const buffer = workbookBuffer({
    Articulos: [{codigo:'AGUA',nombre:'Agua',area:'barra',unidad_base:'unidad',existencia_inicial:0,costo_unitario_inicial:'',minimo:'',objetivo:'',observaciones:''}],
    Presentaciones: [], ConsumoMenu: [],
  });
  const parsed = parseInventoryWorkbook(buffer);
  assert.equal(parsed.payload.articles[0].initial_quantity, 0);
  assert.equal(parsed.errors.length, 0);
});

test('normaliza áreas históricas y conserva nombres o combinaciones dinámicas para validación del servidor', () => {
  const article = (codigo, nombre, area) => ({ codigo,nombre,area,unidad_base:'unidad',existencia_inicial:'',costo_unitario_inicial:'',minimo:'',objetivo:'',observaciones:'' });
  const buffer = workbookBuffer({
    Articulos: [
      article('BAR','Bar','barra'),
      article('KIT','Cocina','cocina'),
      article('BOTH','Ambas','ambas'),
      article('OPS','Operación','Operación general'),
      article('SHARED','Compartido','Barra + Operación general'),
    ],
    Presentaciones: [], ConsumoMenu: [],
  });
  const parsed = parseInventoryWorkbook(buffer);
  assert.deepEqual(Array.from(parsed.errors), []);
  assert.deepEqual(Array.from(parsed.payload.articles, (article) => article.area), ['bar','kitchen','both','Operación general','bar+Operación general']);
});

test('exporta cada combinación válida y recupera sus opciones de configuración', () => {
  const sourceKey = 'menu::premium';
  const article = {
    code:'BASE', name:'Ingrediente', areas:['bar'], base_unit:'unit', usage_type:'consumable',
    precision_scale:0, minimum_quantity:0, target_quantity:null, notes:'', active:true,
  };
  const optionGroups = [
    { code:'BEVERAGE', min_selections:1, max_selections:1, name:'Bebida', options: ['A','B','C','D','E'] },
    { code:'FLAVOR', min_selections:1, max_selections:1, name:'Sabor', options: ['MANGO','BERRIES'] },
  ].map((group) => ({
    ...group, menu_item_source_key:sourceKey, sort_order:0, active:true,
    options: group.options.map((code, sort_order) => ({
      code, group_code:group.code, name:code, sort_order, active:true,
      additional_price:code==='E'?1000:0,
      components:code==='MANGO'?[{ option_code:code,item_id:'base',quantity_base:2,controls_inventory:false }]:[],
    })),
  }));
  const menu = [
    { source_key:sourceKey,name:'Premium',price:21000,tipo:'Bebida',preparation_area:'Barra',visible:true,disponible:true },
    { source_key:'menu::classic',name:'Clásica',price:13000,tipo:'Bebida',preparation_area:'Barra',visible:true,disponible:true },
  ];
  const fixed = [{ menu_item_source_key:sourceKey, quantity_base:1, tracked_component_cost:500, active:true, item_id:'base' }];
  const items = [{ id:'base',name:article.name,base_unit:'unit',last_unit_cost:500,suggested_package_cost:9999 }];
  const profitability = buildInventoryMenuRecipeRows(menu,fixed,items,optionGroups);
  assert.equal(profitability.length,11);
  const premium = profitability.filter((row) => row.source_key===sourceKey);
  assert.equal(new Set(premium.map((row) => row.selections.map((option) => option.option_code).join('+'))).size,10);
  assert.equal(premium.find((row) => row.selections.map((option) => option.option_code).join('+')==='E+MANGO').price,22000);
  assert.equal(premium.find((row) => row.selections.some((option) => option.option_code==='MANGO')).calculated_cost,1500);
  assert.equal(profitability[10].selections,undefined);
  assert.equal(recipeSelectionIsValid(optionGroups,['A']),false);
  assert.equal(recipeSelectionIsValid(optionGroups,['MANGO','MANGO']),false);
  assert.equal(recipeSelectionIsValid(optionGroups,['E','MANGO']),true);
  assert.equal(recipeAdditionalPrice(optionGroups,['E','MANGO']),1000);
  const optionalGroup = { ...optionGroups[1], min_selections:0, max_selections:2 };
  const multi = buildInventoryMenuRecipeRows(menu.slice(0,1),fixed,items,[optionGroups[0],optionalGroup]);
  assert.equal(multi.length,20);
  const config = {
    custom_areas:[], articles:[article], presentations:[], recipes:[],
    option_groups:optionGroups.map(({ options, ...group })=>group),
    menu_options:optionGroups.flatMap((group)=>group.options.map(({ components, ...option })=>option)),
    option_consumption:[{ option_code:'MANGO',item_code:article.code,unit:'unit',quantity_base:2,controls_inventory:false }],
  };
  const workbook = createInventoryExportWorkbook(config,profitability);
  const rows = XLSX.utils.sheet_to_json(workbook.Sheets.RentabilidadMenu);
  assert.equal(rows[8]['Opciones seleccionadas'],'E · MANGO');
  assert.equal(rows[8]['Utilidad bruta'],20500);
  const parsed = parseInventoryWorkbook(XLSX.write(workbook,{type:'buffer',bookType:'xlsx'}));
  assert.deepEqual(Array.from(parsed.errors),[]);
  assert.equal(parsed.payload.option_groups.length,2);
  assert.equal(parsed.payload.menu_options.length,7);
  assert.deepEqual(JSON.parse(JSON.stringify(parsed.payload.option_consumption)),config.option_consumption);
  XLSX.utils.sheet_add_aoa(workbook.Sheets.OpcionesMenu,[['BEVERAGE','A','Duplicada',0,1,'Sí']],{origin:-1});
  const invalid = parseInventoryWorkbook(XLSX.write(workbook,{type:'buffer',bookType:'xlsx'}));
  assert.match(invalid.errors.join(' '),/duplicado: A/);
});
