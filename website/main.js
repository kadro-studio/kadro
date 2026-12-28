// Language switch, download/donation links from config.js.
(function () {
  const site = window.KADRO_SITE;

  const EN = {
    'nav.features': 'Features',
    'nav.workshop': 'Workshop',
    'nav.animate': 'Animation',
    'an.title': 'Kadro Animate — frame-by-frame 2D animation',
    'an.lead':
      'New in the family: draw animation with a pressure-sensitive pen, with keys, onion skin, camera and sound. Right in the browser or on Windows — and free as well.',
    'an.open': 'Open in the browser',
    'an.more': 'Learn more',
    'ws.title': 'Community workshop',
    'ws.lead': 'Effects, transitions, filters, LUTs, title styles and themes from other users. They install into Kadro in one click, and you can publish your own straight from the app.',
    'ws.open': 'Open the workshop',
    'nav.forum': 'Forum',
    'nav.support': 'Support',
    'nav.faq': 'FAQ',
    'nav.download': 'Download',
    'hero.badge': 'Free · source on GitHub · version <span data-version></span>',
    'hero.title': 'Video editing without watermarks, subscriptions or licences',
    'hero.lead':
      'Kadro is a free video editor for Windows. Everything others charge for — a multi-track timeline, colour grading, chroma key, AI subtitles and background removal — available to everyone, for good.',
    'cta.installer': 'Download for Windows',
    'cta.portable': 'Portable version',
    'cta.meta': 'Windows 10 / 11 · 64-bit · about 160 MB · no sign-up',
    'cta.portableHint': 'Portable is a single file that runs without installing. You download its new versions yourself.',
    'cta.warn': 'Browser or Windows won’t let you run it? Here’s what to do',
    'strip.1': 'No watermarks',
    'strip.2': 'No sign-up',
    'strip.3': 'No subscription',
    'strip.4': 'Works offline',
    'strip.5': 'Source on GitHub',
    'features.title': 'Professional-grade tools',
    'features.lead': 'What usually hides behind expensive plans is in Kadro from day one.',
    'f1.t': 'A real timeline',
    'f1.d': 'Unlimited tracks, ripple, roll, slip and slide edits, cutting at scene changes, beat markers, track solo and lock.',
    'f2.t': 'Studio-grade colour',
    'f2.d': 'Colour wheels, RGB curves, HSL selective colour, LUTs (.cube), 18 blend modes, video scopes, chroma key and masks.',
    'f3.t': 'AI on your own computer',
    'f3.d': 'Auto subtitles and background removal run locally: no cloud, no credits, your videos never leave your PC.',
    'f4.t': 'Clean sound',
    'f4.d': 'Noise reduction, EBU R128 loudness normalisation, music ducking under speech, EQ, compressor and voice-over recording.',
    'f5.t': 'Effects and mods',
    'f5.d': 'Shader effects and transitions, animations over your video and animated backgrounds, stickers, stabilisation, picture-in-picture and your own GLSL mods.',
    'f7.t': 'Online library',
    'f7.d': 'Free video, photos, music and sound effects right inside the app — with authors and licences saved in the project.',
    'f8.t': 'Titles and fonts',
    'f8.d': '24 bundled fonts with Cyrillic, 22 title styles, gradients, outlines, shadows and entrance animations.',
    'f9.t': 'Make it yours',
    'f9.d': 'Five themes including a light one, any accent colour, interface scale. Ukrainian, Russian and English.',
    'f6.t': 'Fast export',
    'f6.d': 'NVENC, Quick Sync and AMF hardware encoding. MP4, WebM, ProRes, GIF — up to 4K.',
    'shot2.caption': '4K footage edits smoothly: light copies are made automatically, and video scopes show the colour of every frame.',
    'steps.title': 'Your first video in 5 steps',
    'steps.lead': 'From the files on your disk to a finished video.',
    's1.t': 'Add your files',
    's1.d': 'Press “Add files”, or drag videos, photos and music into the Kadro window.',
    's2.t': 'Put them on the timeline',
    's2.d': 'Drag the files down onto the tracks. The video is put together from left to right.',
    's3.t': 'Cut out what you do not need',
    's3.d': 'Move the red line (the playhead) to where you want to cut and press S. Select the piece you do not need and press Shift+Delete: it goes away and the gap closes.',
    's4.t': 'Add text and music',
    's4.d': 'Ready text styles are on the “Text” tab. Put music on the timeline the same way as video.',
    's5.t': 'Save the finished video',
    's5.d': 'Press “Export”, choose what the video is for, for example YouTube or TikTok, and press “Export” in that window. If Kadro asks where to save the file, choose a folder.',
    'free.title': 'Free means free',
    'free.p1':
      'Kadro sells no licences and hides nothing behind a paid edition. No watermark on export, no trial period, no account. Everyone gets the same program.',
    'free.p2':
      'The source code is publicly available: inspect it, change it, build it yourself. Selling Kadro or copies of it without our permission is not allowed (MIT licence with the Commons Clause). The app collects no data and works offline — the network is only needed once to download AI models, and for the online library.',
    'cmp.paid': 'Paid editors',
    'cmp.price': 'Price',
    'cmp.free': '$0',
    'cmp.sub': 'subscription or licence',
    'cmp.wm': 'Watermark',
    'cmp.no': 'none',
    'cmp.wmFree': 'in the free edition',
    'cmp.ai': 'AI features',
    'cmp.local': 'local, unlimited',
    'cmp.credits': 'cloud, paid credits',
    'cmp.acc': 'Account',
    'cmp.notNeeded': 'not needed',
    'cmp.needed': 'required',
    'cmp.code': 'Public source code',
    'cmp.yes': 'yes',
    'cmp.no2': 'no',
    'support.title': 'Support the project',
    'support.lead': 'Donations are voluntary and unlock nothing — everyone has the same app. They buy more time for new features.',
    'support.other': 'You can also help for free: tell others about Kadro, report a bug or make a mod.',
    'support.soon': 'coming soon',
    'faq.title': 'Questions',
    q1: 'Is it really free? What’s the catch?',
    a1: 'There is no catch. Kadro is free, its source code is publicly available, and the project lives on voluntary support from its users.',
    q2: 'The browser says the file is rarely downloaded, or Windows says “Windows protected your PC”. What do I do?',
    a2: 'Kadro is new and its installer has no digital signature yet, so Chrome, Edge and Windows don’t know the file. This is a caution, not a virus report. <b>Chrome:</b> open the downloads list (Ctrl+J), find Kadro-Setup and choose “Keep” (it may say “Download suspicious file”). <b>Edge:</b> in Downloads, click “…” next to the file → “Keep” → “Show more” → “Keep anyway”. <b>Windows:</b> if you see “Windows protected your PC”, click “More info” → “Run anyway”. The exact wording may differ a little in your version. Download Kadro only from this site or our GitHub page.',
    q2b: 'There is no “Run anyway” or “Keep” button at all. What now?',
    a2b: 'Check Edge first: the “Keep” option hides behind the “…” button next to the file. If Windows 11 says “Smart App Control blocked…”, there is no button by design: this protection runs only signed programs and cannot allow a single app. You can check it in Windows Security → App & browser control → Smart App Control settings. Turning it off lowers protection for all programs, so do it only if you trust the source. On updated Windows 11 you can usually turn it back on there later. On a work or school PC, ask the administrator.',
    q7: 'How do I cut a clip?',
    a7: 'Move the red line (the playhead) to the right place and press S, or use the “Split” button above the timeline. Select the part you do not need and press Delete, or Shift+Delete to close the gap as well. Made a mistake? Press Ctrl+Z.',
    q8: 'How do I add music?',
    a8: 'Add your audio file with “Add files” and drag it onto an audio track. You can also look for music on the “Library” tab; this needs the internet. To change how loud it is, select the music clip: the “Volume” slider is in the clip settings on the right.',
    q9: 'Where is the finished video saved?',
    a9: 'Where you choose: Kadro asks for the place when you start the export. If the project is already saved, Kadro suggests its folder; you can pick another one in the “File” field. When the export is done, press “Play” to watch the video or “Show in folder” to find the file. Saving the project (Ctrl+S) is different: it keeps your edit so you can continue later, it does not make a video.',
    q10: 'The preview stutters. What can I do?',
    a10: 'Lower “Preview quality” under the preview to 1/2 or 1/4. If that is not enough, switch on “Weak PC mode”: “Preferences” → “Performance”. This does not affect the quality of the finished video.',
    q3: 'Do I need the internet?',
    a3: 'No. Only the first time you use an AI feature does the app download its model once (40–250 MB), and the online library and the workshop of course need a connection. On start Kadro checks whether a new version is out; you can turn that off in the settings.',
    q4: 'Which systems are supported?',
    a4: 'Windows 10 and 11 (64-bit). macOS and Linux builds are planned.',
    q5: 'Can I use it for commercial work?',
    a5: 'Yes. Everything you edit is yours, with no royalties or marks.',
    q6: 'How do I make my own effect?',
    a6: 'Effects, transitions and animated elements are written in GLSL in .vrmod files. See MODS.md in the repository.',
    'footer.source': 'Source code',
    'footer.releases': 'All releases',
    'footer.issues': 'Report a bug',
    'footer.forum': 'Forum',
    'footer.contact': 'Feedback',
    'footer.privacy': 'Privacy',
    'footer.note': 'Kadro’s source code: MIT with the Commons Clause (no resale). The Kadro name and logo are not covered by this licence; the site’s design, texts, images and code are © 2026 Kadro contributors, all rights reserved, except third-party material (<a href="https://github.com/kadro-studio/kadro/blob/main/BRAND.md">details</a>). FFmpeg is used as a separate program under its own licence.',
  };
  const UK = {
    "nav.features": "Можливості",
    "nav.workshop": "Майстерня",
    "nav.animate": "Анімація",
    "an.title": "Kadro Animate — покадрова 2D-анімація",
    "an.lead": "Нове в родині: малюйте анімацію пером із натиском, з ключами, калькою, камерою і звуком. Просто в браузері або на Windows — і теж безкоштовно.",
    "an.open": "Відкрити в браузері",
    "an.more": "Докладніше",
    "ws.title": "Майстерня спільноти",
    "ws.lead": "Ефекти, переходи, фільтри, LUT, стилі титрів і теми від інших користувачів. Встановлюються в Kadro одним кліком, а свої можна опублікувати просто з програми.",
    "ws.open": "Відкрити майстерню",
    "nav.forum": "Форум",
    "nav.support": "Підтримати",
    "nav.faq": "Питання",
    "nav.download": "Завантажити",
    "hero.badge": "Безкоштовно · код на GitHub · версія <span data-version></span>",
    "hero.title": "Монтаж без водяних знаків, підписок і ліцензій",
    "hero.lead": "Kadro — безкоштовний відеоредактор для Windows. Усе, за що інші просять гроші: багатодоріжковий таймлайн, кольорокорекція, хромакей, ШІ-субтитри та видалення фону — доступно кожному й назавжди.",
    "cta.installer": "Завантажити для Windows",
    "cta.portable": "Portable-версія",
    "cta.meta": "Windows 10 / 11 · 64-біт · близько 160 МБ · без реєстрації",
    "cta.portableHint": "Portable — один файл, який запускається без встановлення. Нові версії для нього завантажуються вручну.",
    "cta.warn": "Браузер або Windows не дають запустити? Що робити",
    "strip.1": "Без водяних знаків",
    "strip.2": "Без реєстрації",
    "strip.3": "Без підписки",
    "strip.4": "Працює офлайн",
    "strip.5": "Код на GitHub",
    "features.title": "Інструменти професійного рівня",
    "features.lead": "Те, що зазвичай сховано в дорогих тарифах, у Kadro є одразу.",
    "f1.t": "Справжній таймлайн",
    "f1.d": "Необмежені доріжки, ripple-, roll-, slip- і slide-правка, нарізка за змінами сцен, мітки в ритм музики, соло й блокування доріжок.",
    "f2.t": "Колір як у студії",
    "f2.d": "Колірні кола, RGB-криві, вибірковий колір HSL, LUT (.cube), 18 режимів накладання, відеоскопи, хромакей і маски.",
    "f3.t": "ШІ просто на комп’ютері",
    "f3.d": "Автосубтитри й видалення фону працюють локально: без хмари, кредитів і надсилання ваших відео будь-куди.",
    "f4.t": "Чистий звук",
    "f4.d": "Шумозаглушення, нормалізація гучності за EBU R128, автоприглушення музики під голос, еквалайзер, компресор і запис голосу.",
    "f5.t": "Ефекти й моди",
    "f5.d": "Шейдерні ефекти й переходи, анімація поверх відео та анімовані фони, стікери, стабілізація, «картинка в картинці» і власні моди на GLSL.",
    "f6.t": "Швидкий експорт",
    "f6.d": "Апаратне кодування NVENC, Quick Sync і AMF. MP4, WebM, ProRes, GIF — до 4K.",
    "f7.t": "Онлайн-бібліотека",
    "f7.d": "Безкоштовні відео, фото, музика й звуки просто в програмі — з авторами та ліцензіями, що зберігаються в проєкті.",
    "f8.t": "Титри й шрифти",
    "f8.d": "24 вбудовані шрифти з кирилицею, 22 стилі титрів, градієнти, обведення, тіні й анімації появи.",
    "f9.t": "Під себе",
    "f9.d": "П’ять тем, зокрема світла, будь-який колір акценту, масштаб інтерфейсу. Українська, російська та англійська мови.",
    "shot2.caption": "4K-відео монтується плавно: легкі копії створюються самі, а відеоскопи показують колір кадру.",
    "steps.title": "Перше відео за 5 кроків",
    "steps.lead": "Від файлів на диску до готового відео.",
    "s1.t": "Додайте файли",
    "s1.d": "Натисніть «Додати файли» або перетягніть відео, фото й музику у вікно Kadro.",
    "s2.t": "Покладіть їх на таймлайн",
    "s2.d": "Перетягніть файли вниз, на доріжки. Відео складається зліва направо.",
    "s3.t": "Приберіть зайве",
    "s3.d": "Поставте червону лінію відтворення туди, де треба розрізати, і натисніть S. Виберіть зайвий шматок і натисніть Shift+Delete: він зникне, а порожнє місце закриється.",
    "s4.t": "Додайте текст і музику",
    "s4.d": "Готові стилі тексту — на вкладці «Текст». Музику покладіть на таймлайн так само, як відео.",
    "s5.t": "Збережіть готове відео",
    "s5.d": "Натисніть «Експорт», виберіть, для чого відео, наприклад для YouTube чи TikTok, і натисніть «Експортувати». Якщо Kadro запитає, куди зберегти файл, виберіть папку.",
    "free.title": "Безкоштовно — означає безкоштовно",
    "free.p1": "Kadro не продає ліцензій і не ховає функції за платною версією. Немає водяного знака на експорті, немає пробного періоду й облікового запису. Усі отримують ту саму програму.",
    "free.p2": "Вихідний код у відкритому доступі: його можна перевірити, змінити й зібрати самостійно. Продавати Kadro та його копії без нашого дозволу не можна (ліцензія MIT з умовою Commons Clause). Програма не збирає даних і працює без інтернету — мережа потрібна лише один раз, щоб завантажити ШІ-моделі, і для онлайн-бібліотеки.",
    "cmp.paid": "Платні редактори",
    "cmp.price": "Ціна",
    "cmp.free": "0 ₴",
    "cmp.sub": "підписка або ліцензія",
    "cmp.wm": "Водяний знак",
    "cmp.no": "немає",
    "cmp.wmFree": "у безкоштовній версії",
    "cmp.ai": "ШІ-функції",
    "cmp.local": "локально, без лімітів",
    "cmp.credits": "у хмарі, за кредити",
    "cmp.acc": "Обліковий запис",
    "cmp.notNeeded": "не потрібен",
    "cmp.needed": "обов’язковий",
    "cmp.code": "Код у відкритому доступі",
    "cmp.yes": "так",
    "cmp.no2": "ні",
    "support.title": "Підтримати проєкт",
    "support.lead": "Донати добровільні й нічого не відкривають — у всіх однакова програма. Вони допомагають приділяти більше часу новим функціям.",
    "support.other": "Ще можна допомогти безкоштовно: розповісти про Kadro, повідомити про помилку або зробити мод.",
    "faq.title": "Питання",
    "q1": "Це справді безкоштовно? У чому підступ?",
    "a1": "Підступу немає. Kadro безкоштовний, його вихідний код у відкритому доступі, а проєкт живе на добровільну підтримку користувачів.",
    "q2": "Браузер пише, що файл рідко завантажують, або Windows показує синє вікно SmartScreen. Що робити?",
    "a2": "Kadro — нова програма, і її інсталятор поки без цифрового підпису, тому Chrome, Edge і Windows ще не знають цей файл. Це попередження, а не знайдений вірус. <b>Chrome:</b> відкрийте список завантажень (Ctrl+J), знайдіть Kadro-Setup і виберіть «Зберегти» (може називатися «Завантажити підозрілий файл»). <b>Edge:</b> у «Завантаженнях» натисніть «…» біля файлу → «Зберегти» → «Показати більше» → «Усе одно зберегти». <b>Windows:</b> у синьому вікні SmartScreen натисніть «Докладніше» → «Усе одно запустити». Назви пунктів у вашій версії можуть трохи відрізнятися. Завантажуйте Kadro лише з цього сайту або з нашої сторінки на GitHub.",
    "q2b": "Кнопки «Усе одно запустити» чи «Зберегти» взагалі немає. Що робити?",
    "a2b": "Спершу перевірте Edge: пункт «Зберегти» схований під кнопкою «…» біля файлу. Якщо Windows 11 пише, що програму заблокувало «Розумне керування програмами» (Smart App Control), кнопки немає навмисно: цей захист запускає лише підписані програми й не дозволяє винятку для однієї програми. Перевірити його можна тут: «Безпека Windows» → «Керування програмами й браузером» → параметри розумного керування програмами. Вимкнення знижує захист для всіх програм, тому робіть це, лише якщо довіряєте джерелу. В оновленій Windows 11 його зазвичай можна потім знову ввімкнути там само. На робочому чи шкільному комп’ютері зверніться до адміністратора.",
    "q7": "Як розрізати кліп?",
    "a7": "Поставте червону лінію відтворення в потрібне місце й натисніть S або кнопку «Розрізати» над таймлайном. Зайву частину виберіть і видаліть клавішею Delete, а щоб одразу закрити порожнє місце — Shift+Delete. Помилилися — натисніть Ctrl+Z.",
    "q8": "Як додати музику?",
    "a8": "Додайте свій аудіофайл кнопкою «Додати файли» й перетягніть його на звукову доріжку. Музику можна також знайти на вкладці «Бібліотека» — для цього потрібен інтернет. Щоб змінити гучність, виберіть кліп із музикою: повзунок «Гучність» — у налаштуваннях кліпу праворуч.",
    "q9": "Де зберігається готове відео?",
    "a9": "Там, де ви вкажете: Kadro питає про місце, коли ви починаєте експорт. Якщо проєкт уже збережено, Kadro запропонує його папку — іншу можна вибрати в полі «Файл». Після експорту натисніть «Відтворити», щоб подивитися відео, або «Показати в папці», щоб знайти файл. Збереження проєкту (Ctrl+S) — це інше: воно зберігає монтаж, щоб продовжити пізніше, а не відео.",
    "q10": "Перегляд гальмує. Що робити?",
    "a10": "Зменште «Якість перегляду» під вікном перегляду до 1/2 або 1/4. Якщо цього мало, увімкніть «Режим слабкого комп’ютера»: «Налаштування програми» → «Продуктивність». На якість готового відео це не впливає.",
    "q3": "Чи потрібен інтернет?",
    "a3": "Ні. Лише під час першого використання ШІ-функцій програма один раз завантажує моделі (від 40 до 250 МБ), а онлайн-бібліотека й майстерня, звісно, працюють через мережу. Під час запуску Kadro перевіряє, чи не вийшла нова версія, — це можна вимкнути в налаштуваннях.",
    "q4": "Які системи підтримуються?",
    "a4": "Windows 10 і 11 (64-біт). Збірки для macOS і Linux заплановані.",
    "q5": "Чи можна використовувати для комерційних проєктів?",
    "a5": "Так. Усе, що ви змонтували, належить вам, без жодних відрахувань і позначок.",
    "q6": "Як зробити свій ефект?",
    "a6": "Ефекти, переходи й анімовані елементи пишуться на GLSL у файлах .vrmod. Інструкція — у MODS.md у репозиторії.",
    "footer.source": "Вихідний код",
    "footer.releases": "Усі версії",
    "footer.issues": "Повідомити про помилку",
    "footer.forum": "Форум",
    "footer.contact": "Зворотний зв’язок",
    "footer.privacy": "Приватність",
    "footer.note": "Вихідний код Kadro — MIT з умовою Commons Clause (без права продажу). Назва й логотип Kadro не підпадають під цю ліцензію, а дизайн, тексти, зображення й код сайту — © 2026 Kadro contributors, усі права захищено, крім сторонніх матеріалів (<a href='https://github.com/kadro-studio/kadro/blob/main/BRAND.md'>докладніше</a>). FFmpeg використовується як окрема програма під власною ліцензією.",
  };
  const SOON = { ru: 'скоро', uk: 'незабаром', en: EN['support.soon'] };
  const DOWNLOADS = { uk: 'Завантажень: {n}', ru: 'Скачиваний: {n}', en: 'Downloads: {n}' };
  const LOCALE = { uk: 'uk-UA', ru: 'ru-RU', en: 'en-US' };
  const COPY = { uk: ['Копіювати', 'Скопійовано'], ru: ['Копировать', 'Скопировано'], en: ['Copy', 'Copied'] };
  const WALLET_WARN = {
    uk: 'Надсилайте монету лише в мережі, вказаній поруч з адресою: переказ в іншій мережі втрачається.',
    ru: 'Отправляйте монету только в сети, указанной рядом с адресом: перевод в другой сети теряется.',
    en: 'Send each coin only on the network shown next to its address: transfers on another network are lost.',
  };

  // Original (Russian) texts are kept from the markup.
  const nodes = [...document.querySelectorAll('[data-i18n]')];
  const RU = Object.fromEntries(nodes.map((n) => [n.dataset.i18n, n.innerHTML]));

  function stored() {
    try {
      return localStorage.getItem('kadro.lang');
    } catch {
      return null;
    }
  }

  function apply(lang) {
    const dict = lang === 'en' ? EN : lang === 'uk' ? UK : RU;
    for (const n of nodes) {
      const v = dict[n.dataset.i18n];
      if (v !== undefined) n.innerHTML = v;
    }
    for (const v of document.querySelectorAll('[data-version]')) v.textContent = site.version;
    document.documentElement.lang = lang;
    document.getElementById('lang').value = lang;
    for (const img of document.querySelectorAll('[data-shot]')) img.src = `assets/${img.dataset.shot}-${lang}.webp`;
    for (const a of document.querySelectorAll('[data-app]')) a.href = `animate/app/?lang=${lang}`;
    renderLinks(lang);
    renderDownloads(lang);
    try {
      localStorage.setItem('kadro.lang', lang);
    } catch {
      // private mode
    }
  }

  const local = (v, lang) => (v && typeof v === 'object' ? (v[lang] ?? v.en) : v);

  const links = { ...site.links };
  if (site.repo) {
    const gh = `https://github.com/${site.repo}`;
    const dl = `${gh}/releases/download/v${site.version}`;
    links.installer ||= `${dl}/Kadro-Setup-${site.version}.exe`;
    links.portable ||= `${dl}/Kadro-${site.version}-portable.exe`;
    links.source ||= gh;
    links.releases ||= `${gh}/releases`;
    links.issues ||= `${gh}/issues`;
  }

  function renderLinks(lang) {
    const soon = SOON[lang] ?? SOON.en;
    for (const a of document.querySelectorAll('[data-link]')) {
      const url = links[a.dataset.link];
      if (url) {
        a.href = url;
        a.classList.remove('disabled');
        a.removeAttribute('title');
      } else {
        a.href = '#download';
        a.classList.add('disabled');
        a.title = soon;
      }
    }
    const list = document.getElementById('donate-list');
    list.textContent = '';
    for (const d of site.donate) {
      const wallets = (d.wallets ?? []).filter((w) => w.address);
      const active = !!d.url || wallets.length > 0;
      const card = document.createElement(d.url ? 'a' : wallets.length ? 'button' : 'div');
      card.className = `donate-card${active ? '' : ' disabled'}${wallets.length && walletsOpen ? ' open' : ''}`;
      if (d.url) {
        card.href = d.url;
        card.target = '_blank';
        card.rel = 'noopener';
      } else if (wallets.length) {
        card.type = 'button';
        card.setAttribute('aria-expanded', String(walletsOpen));
        card.addEventListener('click', () => {
          walletsOpen = !walletsOpen;
          renderLinks(lang);
        });
      }
      const text = document.createElement('div');
      const name = document.createElement('strong');
      name.textContent = local(d.name, lang);
      text.append(name);
      if (d.note) {
        const sub = document.createElement('small');
        sub.textContent = local(d.note, lang);
        text.append(sub);
      }
      const note = document.createElement('span');
      note.textContent = d.url ? '→' : wallets.length ? (walletsOpen ? '▴' : '▾') : soon;
      card.append(text, note);
      list.append(card);
    }
    renderWallets(lang);
  }

  // Download counter: installer and portable downloads of every Kadro release on GitHub (Kadro Animate
  // installers live in the same repository and are counted on their own page), kept for an hour so
  // visitors do not use up the API limit.
  let downloads = null;
  const DL_KEY = 'kadro.downloads';

  function renderDownloads(lang) {
    const el = document.getElementById('downloads');
    if (!el) return;
    el.hidden = !downloads;
    if (downloads) el.textContent = (DOWNLOADS[lang] ?? DOWNLOADS.en).replace('{n}', downloads.toLocaleString(LOCALE[lang] ?? 'en-US'));
  }

  async function loadDownloads() {
    if (!site.repo) return;
    try {
      const cached = JSON.parse(localStorage.getItem(DL_KEY) ?? 'null');
      if (cached && Date.now() - cached.at < 3600000) {
        downloads = cached.n;
        return;
      }
    } catch {
      // private mode
    }
    try {
      const r = await fetch(`https://api.github.com/repos/${site.repo}/releases?per_page=100`);
      if (!r.ok) return;
      const releases = await r.json();
      const kadro = (a) => a.name.endsWith('.exe') && !a.name.startsWith('Kadro-Animate');
      downloads = releases.reduce((sum, rel) => sum + rel.assets.filter(kadro).reduce((s, a) => s + a.download_count, 0), 0);
      try {
        localStorage.setItem(DL_KEY, JSON.stringify({ n: downloads, at: Date.now() }));
      } catch {
        // private mode
      }
    } catch {
      // offline or rate-limited: the counter just stays hidden
    }
  }

  let walletsOpen = false;

  /** Crypto addresses with copy buttons, shown under the donation cards. */
  function renderWallets(lang) {
    const box = document.getElementById('wallets');
    const wallets = site.donate.flatMap((d) => (d.wallets ?? []).filter((w) => w.address));
    box.hidden = !walletsOpen || wallets.length === 0;
    box.textContent = '';
    if (box.hidden) return;
    const [copyLabel, copiedLabel] = COPY[lang] ?? COPY.en;
    for (const w of wallets) {
      const row = document.createElement('div');
      row.className = 'wallet';
      const head = document.createElement('div');
      head.className = 'wallet-head';
      const coin = document.createElement('strong');
      coin.textContent = w.coin;
      const net = document.createElement('span');
      net.textContent = w.network;
      head.append(coin, net);
      const addr = document.createElement('code');
      addr.textContent = w.address;
      const copy = document.createElement('button');
      copy.type = 'button';
      copy.className = 'btn-copy';
      copy.textContent = copyLabel;
      copy.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(w.address);
        } catch {
          // Clipboard blocked: select the text so it can be copied by hand.
          getSelection()?.selectAllChildren(addr);
        }
        copy.textContent = copiedLabel;
        setTimeout(() => (copy.textContent = copyLabel), 1600);
      });
      row.append(head, addr, copy);
      box.append(row);
    }
    const warn = document.createElement('p');
    warn.className = 'wallet-warn';
    warn.textContent = WALLET_WARN[lang] ?? WALLET_WARN.en;
    box.append(warn);
  }

  const nav = navigator.language?.toLowerCase() ?? '';
  const saved = stored();
  const initial = ['uk', 'ru', 'en'].includes(saved) ? saved : nav.startsWith('uk') ? 'uk' : nav.startsWith('ru') ? 'ru' : 'en';
  apply(initial);
  loadDownloads().then(() => renderDownloads(document.documentElement.lang));
  document.getElementById('lang').addEventListener('change', (e) => apply(e.target.value));
})();

// Open the answer about download warnings when its link under the download button is used.
(() => {
  const openWarn = () => {
    const d = document.getElementById('faq-warning');
    if (d) d.open = true;
  };
  document.addEventListener('click', (e) => {
    if (e.target.closest && e.target.closest('a[href="#faq-warning"]')) openWarn();
  });
  if (location.hash === '#faq-warning') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', openWarn);
    else openWarn();
  }
})();
