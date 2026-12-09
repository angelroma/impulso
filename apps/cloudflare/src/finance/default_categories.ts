// The categories every new workspace starts with: general, two levels deep, in Mexican Spanish.
// Who was paid (Telmex, ChatGPT) is a payee, never a category.
import { type Db, nameKey, q } from '../db.ts';

type Kind = 'income' | 'expense';

const DEFAULT_CATEGORIES: readonly (readonly [
  Kind,
  string,
  readonly string[],
])[] = [
  [
    'expense',
    'Comida y bebidas',
    ['Bar, café', 'Supermercado', 'Restaurante, comida rápida'],
  ],
  [
    'expense',
    'Compras',
    [
      'Ropa y calzado',
      'Farmacia',
      'Electrónica, accesorios',
      'Tiempo libre',
      'Regalos',
      'Salud y belleza',
      'Hogar, jardín',
      'Joyería, accesorios',
      'Niños',
      'Mascotas',
      'Papelería, herramientas',
    ],
  ],
  [
    'expense',
    'Vivienda',
    [
      'Luz, agua, gas',
      'Mantenimiento, reparaciones',
      'Hipoteca',
      'Seguro de vivienda',
      'Renta',
      'Servicios',
    ],
  ],
  [
    'expense',
    'Transporte',
    ['Viajes de negocios', 'Larga distancia', 'Transporte público', 'Taxi'],
  ],
  [
    'expense',
    'Vehículos',
    [
      'Combustible',
      'Arrendamiento',
      'Estacionamiento',
      'Renta de vehículos',
      'Seguro de vehículo',
      'Mantenimiento de vehículo',
    ],
  ],
  [
    'expense',
    'Vida y entretenimiento',
    [
      'Deporte, fitness',
      'Alcohol, tabaco',
      'Libros, audio, suscripciones',
      'Donaciones',
      'Cultura, eventos deportivos',
      'Educación, desarrollo',
      'Salud, médico',
      'Pasatiempos',
      'Vacaciones, viajes, hoteles',
      'Eventos de la vida',
      'Lotería, apuestas',
      'TV, streaming',
      'Bienestar, belleza',
    ],
  ],
  [
    'expense',
    'Comunicaciones, PC',
    [
      'Internet',
      'Teléfono, celular',
      'Servicios postales',
      'Software, apps, juegos',
      'Suscripciones',
    ],
  ],
  [
    'expense',
    'Gastos financieros',
    [
      'Asesoría',
      'Cargos, comisiones',
      'Pensión alimenticia',
      'Multas',
      'Seguros',
      'Préstamos, intereses',
      'Impuestos',
    ],
  ],
  [
    'expense',
    'Inversiones',
    [
      'Colecciones',
      'Inversiones financieras',
      'Bienes raíces',
      'Ahorros',
      'Vehículos, bienes muebles',
    ],
  ],
  ['expense', 'Otros', []],
  [
    'income',
    'Ingresos',
    [
      'Cheques, cupones',
      'Pensión alimenticia',
      'Cuotas y subvenciones',
      'Regalos',
      'Intereses, dividendos',
      'Préstamos, rentas',
      'Lotería, apuestas',
      'Reembolsos',
      'Ingresos por renta',
      'Ventas',
      'Salario, facturas',
    ],
  ],
];

/** Gives a new, empty workspace the default categories. */
export function seedDefaultCategories(db: Db, workspaceId: string): void {
  const insert = (
    name: string,
    kind: Kind,
    parentId: string | null,
  ): string => {
    const id = crypto.randomUUID();
    db.run(q`
      INSERT INTO categories (id, workspace_id, name, name_key, kind, parent_id, created_at,
        updated_at)
      VALUES (${id}, ${workspaceId}, ${name}, ${nameKey(name)}, ${kind}, ${parentId}, ${db.now},
        ${db.now})`);
    return id;
  };
  for (const [kind, parent, children] of DEFAULT_CATEGORIES) {
    const parentId = insert(parent, kind, null);
    for (const child of children) insert(child, kind, parentId);
  }
}
