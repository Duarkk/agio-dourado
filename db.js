const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const bcrypt = require('bcryptjs');

const DB_PATH = process.env.DB_PATH || path.join(__dirname, 'agio_dourado.db');
const db = new DatabaseSync(DB_PATH);

db.exec('PRAGMA foreign_keys = ON;');
db.exec('PRAGMA journal_mode = WAL;');

function slugify(str) {
  return String(str || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'categoria';
}

function ensureColumn(tableName, colName, colDef) {
  const cols = db.prepare(`PRAGMA table_info(${tableName})`).all();
  if (!cols.some(c => c.name === colName)) {
    db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${colName} ${colDef}`);
  }
}

function initDatabase() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      display_name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('admin', 'player')) DEFAULT 'player',
      balance REAL NOT NULL DEFAULT 0,
      reputation_title TEXT NOT NULL DEFAULT 'Recém-Chegado',
      merchant_note TEXT NOT NULL DEFAULT 'Ainda não troquei palavras suficientes com esta alma para julgar seu valor.',
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS sessions (
      sid TEXT PRIMARY KEY,
      data TEXT NOT NULL,
      expires INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tags (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE NOT NULL,
      slug TEXT UNIQUE NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 100,
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      effects TEXT DEFAULT '',
      history_lore TEXT DEFAULT '',
      price REAL NOT NULL DEFAULT 0,
      image_url TEXT,
      image_fit TEXT NOT NULL DEFAULT 'cover',
      image_ratio TEXT NOT NULL DEFAULT '1:1',
      in_stock INTEGER NOT NULL DEFAULT 1,
      estoque_inicial INTEGER NOT NULL DEFAULT 1,
      estoque_atual INTEGER NOT NULL DEFAULT 1,
      is_exclusive INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS item_tags (
      item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
      tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
      PRIMARY KEY (item_id, tag_id)
    );

    CREATE TABLE IF NOT EXISTS item_gallery_images (
      item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
      position INTEGER NOT NULL CHECK(position BETWEEN 2 AND 3),
      image_url TEXT NOT NULL,
      PRIMARY KEY (item_id, position)
    );

    CREATE TABLE IF NOT EXISTS item_visibility (
      item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      PRIMARY KEY (item_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS unlocked_items (
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      item_id INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
      unlocked_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      PRIMARY KEY (user_id, item_id)
    );

    CREATE TABLE IF NOT EXISTS purchases (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      item_id INTEGER REFERENCES items(id) ON DELETE SET NULL,
      item_name TEXT NOT NULL,
      item_image TEXT,
      unit_price REAL NOT NULL,
      quantity INTEGER NOT NULL DEFAULT 1,
      total_price REAL NOT NULL,
      purchased_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS contracts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      image_url TEXT,
      difficulty TEXT NOT NULL DEFAULT 'Perigoso',
      reward_money REAL NOT NULL DEFAULT 0,
      reward_extras TEXT DEFAULT '',
      deadline TEXT DEFAULT '',
      punishment TEXT DEFAULT '',
      status TEXT NOT NULL CHECK(status IN ('open', 'closed')) DEFAULT 'open',
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS contract_acceptances (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      contract_id INTEGER NOT NULL REFERENCES contracts(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      accepted_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
      UNIQUE(contract_id, user_id)
    );

    CREATE TABLE IF NOT EXISTS coupons (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      code TEXT UNIQUE NOT NULL,
      benefit_type TEXT NOT NULL CHECK(benefit_type IN ('percent', 'fixed', 'unlock_item')),
      benefit_value REAL NOT NULL DEFAULT 0,
      unlock_item_id INTEGER REFERENCES items(id) ON DELETE SET NULL,
      applies_to_all INTEGER NOT NULL DEFAULT 1,
      usage_rule TEXT NOT NULL CHECK(usage_rule IN ('once_per_player', 'unlimited')) DEFAULT 'once_per_player',
      active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS coupon_tags (
      coupon_id INTEGER NOT NULL REFERENCES coupons(id) ON DELETE CASCADE,
      tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE,
      PRIMARY KEY (coupon_id, tag_id)
    );

    CREATE TABLE IF NOT EXISTS coupon_usages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      coupon_id INTEGER NOT NULL REFERENCES coupons(id) ON DELETE CASCADE,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      used_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );

    CREATE TABLE IF NOT EXISTS activity_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL,
      actor_name TEXT NOT NULL,
      description TEXT NOT NULL,
      details_json TEXT DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
    );
  `);

  // Migrações seguras caso o banco já exista
  ensureColumn('items', 'effects', "TEXT DEFAULT ''");
  ensureColumn('items', 'history_lore', "TEXT DEFAULT ''");
  ensureColumn('items', 'image_fit', "TEXT NOT NULL DEFAULT 'cover'");
  ensureColumn('items', 'image_ratio', "TEXT NOT NULL DEFAULT '9:16'");
  // Formato único da vitrine: todo item (inclusive legados em 1:1) passa a usar 9:16.
  db.exec("UPDATE items SET image_ratio = '9:16' WHERE image_ratio IS NULL OR image_ratio <> '9:16'");
  ensureColumn('contracts', 'image_original_url', "TEXT");
  ensureColumn('contracts', 'image_crop_json', "TEXT");
  ensureColumn('contracts', 'image_modal_url', "TEXT");
  ensureColumn('contracts', 'image_modal_crop_json', "TEXT");
  db.exec("UPDATE contracts SET image_original_url = image_url WHERE image_original_url IS NULL AND image_url IS NOT NULL");
  db.exec("UPDATE contracts SET image_modal_url = image_url WHERE image_modal_url IS NULL AND image_url IS NOT NULL");
  ensureColumn('items', 'image_original_url', "TEXT");
  ensureColumn('items', 'image_crop_json', "TEXT");
  ensureColumn('item_gallery_images', 'original_image_url', "TEXT");
  ensureColumn('item_gallery_images', 'crop_json', "TEXT");
  // Backfill: keep originals for legacy rows so crop can be re-adjusted later.
  db.exec("UPDATE items SET image_original_url = image_url WHERE image_original_url IS NULL AND image_url IS NOT NULL");
  db.exec("UPDATE item_gallery_images SET original_image_url = image_url WHERE original_image_url IS NULL AND image_url IS NOT NULL");
  ensureColumn('items', 'estoque_inicial', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn('items', 'estoque_atual', 'INTEGER NOT NULL DEFAULT 1');
  ensureColumn('items', 'is_exclusive', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('users', 'display_name', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('users', 'password_hash', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('users', 'role', "TEXT NOT NULL DEFAULT 'player'");
  ensureColumn('users', 'balance', 'REAL NOT NULL DEFAULT 0');
  ensureColumn('users', 'reputation_title', "TEXT NOT NULL DEFAULT 'Recém-Chegado'");
  ensureColumn('users', 'merchant_note', "TEXT NOT NULL DEFAULT 'Ainda não troquei palavras suficientes com esta alma para julgar seu valor.'");
  ensureColumn('users', 'created_at', "TEXT NOT NULL DEFAULT ''");
  ensureColumn('users', 'share_inventory', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('purchases', 'quantity_used', 'INTEGER NOT NULL DEFAULT 0');
  ensureColumn('coupons', 'cart_rule', "TEXT NOT NULL DEFAULT 'multi_item_multi_qty' CHECK(cart_rule IN ('single_item_multi_qty', 'multi_item_multi_qty', 'multi_item_single_qty', 'single_item_single_qty'))");
  const duplicateUsernames = db.prepare(`
    SELECT 1 FROM users
    GROUP BY username COLLATE NOCASE
    HAVING COUNT(*) > 1
    LIMIT 1
  `).get();
  if (!duplicateUsernames) {
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username_nocase ON users(username COLLATE NOCASE)');
  }

  // Seed Mestre (Admin único)
  const adminUser = process.env.ADMIN_USER || 'mestre';
  const adminPass = process.env.ADMIN_PASS || 'admin123';
  const existingAdmin = db.prepare(`SELECT id FROM users WHERE role = 'admin' LIMIT 1`).get();
  if (!existingAdmin) {
    const hash = bcrypt.hashSync(adminPass, 10);
    db.prepare(`
      INSERT INTO users (username, display_name, password_hash, role, balance, reputation_title, merchant_note)
      VALUES (?, ?, ?, 'admin', 0, 'O Mercador', 'Dono do Ágio Dourado. Toda dívida será cobrada.')
    `).run(adminUser, 'Mestre do Ágio', hash);
  }

  // Seed jogador de exemplo (se não houver nenhum player)
  const existingPlayer = db.prepare(`SELECT id FROM users WHERE role = 'player' LIMIT 1`).get();
  if (!existingPlayer) {
    const playerHash = bcrypt.hashSync('123456', 10);
    db.prepare(`
      INSERT INTO users (username, display_name, password_hash, role, balance, reputation_title, merchant_note)
      VALUES (?, ?, ?, 'player', ?, ?, ?)
    `).run(
      'investigador',
      'Arthur Vance',
      playerHash,
      1800,
      'Freguês Curioso',
      'Olhos atentos demais para quem entra num beco tão escuro. Paga em dia, mas faz perguntas perigosas.'
    );
  }

  // Seed Tags iniciais
  const defaultTags = [
    { name: 'Sobrevivência', sort_order: 1 },
    { name: 'Itens amaldiçoados', sort_order: 2 },
    { name: 'Relíquias do Outro Lado', sort_order: 3 },
    { name: 'Antiguidades', sort_order: 4 },
    { name: 'Documentos', sort_order: 5 },
    { name: 'Naturais e Herbáceos', sort_order: 6 },
    { name: 'Sem classificação', sort_order: 99 }
  ];

  const insertTag = db.prepare(`
    INSERT OR IGNORE INTO tags (name, slug, sort_order) VALUES (?, ?, ?)
  `);
  for (const t of defaultTags) {
    insertTag.run(t.name, slugify(t.name), t.sort_order);
  }

  // Seed Itens iniciais (se tabela vazia)
  const itemCount = db.prepare('SELECT COUNT(*) as count FROM items').get().count;
  if (itemCount === 0) {
    const tagRows = db.prepare('SELECT id, name FROM tags').all();
    const tagMap = new Map(tagRows.map(r => [r.name, r.id]));

    const seedItems = [
      {
        name: 'Lanterna de Óleo Sombrio',
        description: 'Queima com chama âmbar baixa que não atrai atenção indesejada. Ilumina apenas o essencial.',
        effects: 'Concede +2 em testes de Percepção na escuridão e revela rastros recentes de sangue ou ectoplasma a até 6 metros.',
        history_lore: 'Forjada no subsolo de Praga em 1911 para os coletores de cadáveres da Ordem do Crepúsculo. Seu óleo nunca congela e, segundo relatos, a chama treme mais forte quando alguém mente por perto. O último portador desapareceu nos túneis sob a estação central deixando apenas a lanterna ainda acesa.',
        price: 320,
        image_url: '/img/item-lanterna.svg',
        in_stock: 1,
        estoque_inicial: 3,
        estoque_atual: 3,
        tags: ['Sobrevivência', 'Antiguidades']
      },
      {
        name: 'Kit de Sutura de Campo',
        description: 'Agulhas cirúrgicas de aço negro, linha encerada e tintura de iodo forte.',
        effects: 'Permite estancar sangramentos graves em 1 rodada e recupera +1d6 pontos de vida em tratamento de emergência (3 usos).',
        history_lore: 'Pertenceu a um médico militar que operava atrás das linhas durante o cerco de Varsóvia. Ele descobriu que o fio tratado com resina de pinheiro negro impedia que feridas causadas por criaturas paranormais continuassem apodrecendo.',
        price: 240,
        image_url: '/img/item-kit.svg',
        in_stock: 1,
        estoque_inicial: 4,
        estoque_atual: 4,
        tags: ['Sobrevivência']
      },
      {
        name: 'Relógio de Bolso de Ossos',
        description: 'Ponteiro único que gira no sentido anti-horário quando algo do Outro Lado se aproxima.',
        effects: 'Vibra em silêncio no bolso sempre que houver manifestação paranormal em um raio de 20 metros. Uma vez por sessão, permite repetir um teste de Sanidade (custa 1 ponto de esforço).',
        history_lore: 'Esculpido a partir do fêmur de um relojoeiro cego que dizia ouvir o tempo andar para trás antes de cada tragédia. Três proprietários anteriores anotaram a hora exata da própria morte no verso da tampa — todas no sentido inverso.',
        price: 950,
        image_url: '/img/item-relogio.svg',
        in_stock: 1,
        estoque_inicial: 1,
        estoque_atual: 1,
        tags: ['Itens amaldiçoados', 'Relíquias do Outro Lado']
      },
      {
        name: 'Cálice da Segunda Vigília',
        description: 'Prata escurecida gravada com sigilos quase apagados. Qualquer líquido nele torna-se salgado.',
        effects: 'Ao beber água benta ou sangue do próprio portador neste cálice, o usuário ganha resistência temporária a possessão por 1 hora.',
        history_lore: 'Encontrado nas ruínas inundadas da Capela de São Severino. Os monges da Segunda Vigília usavam-no para suportar interrogações de entidades sem ceder a mente. Dizem que um comprador levou o exemplar irmão e nunca mais pronunciou uma palavra.',
        price: 1200,
        image_url: '/img/item-calice.svg',
        in_stock: 1,
        estoque_inicial: 1,
        estoque_atual: 0,
        tags: ['Relíquias do Outro Lado', 'Antiguidades']
      },
      {
        name: 'Dossiê do Sanatório Santa Clara',
        description: 'Páginas amareladas, parcialmente queimadas, contendo listas de pacientes entre 1928 e 1933.',
        effects: 'Concede vantagem narrativa e +3 em testes de Investigação ligados a cultos médicos ou ao sobrenome Bellamy.',
        history_lore: 'Resgatado dos arquivos condenados antes do incêndio oficial de 1934. Nas margens há anotações feitas à lápis por uma enfermeira que descreve "pacientes cujas sombras não acompanhavam a luz das lâmpadas".',
        price: 480,
        image_url: '/img/item-dossie.svg',
        in_stock: 1,
        estoque_inicial: 2,
        estoque_atual: 2,
        tags: ['Documentos']
      },
      {
        name: 'Frasco de Beladona Rubra',
        description: 'Extrato concentrado colhido sob lua minguante para estabilizar tremores e calar o pânico.',
        effects: 'Remove estados de Pânico/Medo por 1 cena e reduz penalidades de dor. Uso excessivo causa alucinações visuais.',
        history_lore: 'Cultivada exclusivamente em terra misturada com cinzas de velas consagradas. O mercador garante que cada gota foi filtrada três vezes em seda negra, embora a cor lembre sangue arterial.',
        price: 390,
        image_url: '/img/item-frasco.svg',
        in_stock: 1,
        estoque_inicial: 5,
        estoque_atual: 5,
        tags: ['Naturais e Herbáceos', 'Itens amaldiçoados']
      },
      {
        name: 'Chave Sem Fechadura',
        description: 'Encontrada em um casaco sem dono no subsolo do porto. Permanece gelada mesmo no fogo.',
        effects: 'Pode abrir qualquer tranca comum uma única vez, derretendo gelo ao redor do tambor — ou revelar uma porta oculta quando segurada diante de espelhos antigos.',
        history_lore: 'Um estivador jurou que a chave apareceu dentro de sua marmita fechada após uma noite de nevoeiro espesso no Cais 9. Desde então, todos os cães da rua latem quando ela passa.',
        price: 600,
        image_url: '/img/item-chave.svg',
        in_stock: 1,
        estoque_inicial: 1,
        estoque_atual: 1,
        tags: ['Sem classificação']
      }
    ];

    const insertItem = db.prepare(`
      INSERT INTO items (name, description, effects, history_lore, price, image_url, in_stock, estoque_inicial, estoque_atual, is_exclusive)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
    `);
    const insertItemTag = db.prepare(`
      INSERT OR IGNORE INTO item_tags (item_id, tag_id) VALUES (?, ?)
    `);

    for (const item of seedItems) {
      const info = insertItem.run(
        item.name, item.description, item.effects, item.history_lore,
        item.price, item.image_url, item.in_stock, item.estoque_inicial, item.estoque_atual
      );
      const itemId = Number(info.lastInsertRowid);
      for (const tName of item.tags) {
        const tagId = tagMap.get(tName);
        if (tagId) insertItemTag.run(itemId, tagId);
      }
    }
  } else {
    // Garantir que itens antigos do seed recebam lore/efeitos de exemplo se estiverem vazios
    const emptyLoreItems = db.prepare("SELECT id, name FROM items WHERE (effects IS NULL OR effects = '') AND (history_lore IS NULL OR history_lore = '')").all();
    const updLore = db.prepare('UPDATE items SET effects = ?, history_lore = ? WHERE id = ?');
    for (const it of emptyLoreItems) {
      updLore.run(
        'Efeito registrado apenas nos tomos do mercador. Consulte o Mestre para detalhes mecânicos em cena.',
        `Registros apontam que "${it.name}" trocou de mãos pelo menos quatro vezes antes de chegar ao balcão do Ágio Dourado. Nenhum antigo dono permaneceu tempo suficiente para reclamar garantia.`,
        it.id
      );
    }
    // Sincronizar estoque se algum item antigo estiver com in_stock = 0 e estoque_atual = 1
    db.prepare('UPDATE items SET estoque_atual = 0 WHERE in_stock = 0 AND estoque_atual = 1 AND estoque_inicial = 1').run();
  }

  // Seed Contratos iniciais (se tabela vazia)
  const contractCount = db.prepare('SELECT COUNT(*) as count FROM contracts').get().count;
  if (contractCount === 0) {
    const insertContract = db.prepare(`
      INSERT INTO contracts (title, description, image_url, difficulty, reward_money, reward_extras, deadline, punishment, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open')
    `);

    insertContract.run(
      'Recolha no Necrotério Municipal',
      'Um caixote selado em cera dourada foi entregue por engano no setor de autópsias antes do amanhecer. Traga-o intacto, sem abrir o lacre e sem que o vigia noturno note sua presença.',
      '/img/contract-necroterio.svg',
      'Perigoso',
      1400,
      'Desconto de 15% na próxima relíquia e uma chave de acesso aos fundos.',
      'Até a próxima sexta-feira, às 03h00',
      'Confisco de garantia pessoal e corte imediato de crédito na loja.'
    );

    insertContract.run(
      'O Testamento do Antiquário',
      'Os herdeiros de Corvus Bellamy desapareceram após lerem a última página do inventário. Recupere o envelope lacrado escondido atrás do retrato na biblioteca da mansão.',
      '/img/contract-mansao.svg',
      'Mortal',
      2800,
      'Um documento sigiloso sobre a Ordem e um frasco de Beladona Rubra.',
      '72 horas após o aceite',
      'Seu nome será repassado aos cobradores da Família Bellamy.'
    );

    insertContract.run(
      'Entrega Silenciosa no Cais 9',
      'Leve uma mala de couro preto até o galpão 9 no cais leste. Bata três vezes na porta de ferro, entregue ao homem de chapéu cinza e saia sem olhar para o rio.',
      '/img/contract-cais.svg',
      'Fácil',
      750,
      'Reputação elevada com o mercador.',
      'Hoje, antes da meia-noite',
      'Juros dobrados sobre qualquer compra futura.'
    );
  }

  // Seed Cupom inicial (se vazio)
  const couponCount = db.prepare('SELECT COUNT(*) as count FROM coupons').get().count;
  if (couponCount === 0) {
    db.prepare(`
      INSERT INTO coupons (code, benefit_type, benefit_value, applies_to_all, usage_rule, active)
      VALUES ('SANGUE10', 'percent', 10, 1, 'once_per_player', 1)
    `).run();
  }
}

initDatabase();

module.exports = { db, slugify, DB_PATH };
