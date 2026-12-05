const STORAGE_KEY = 'gory_pair_room_messages_v1';
const IMAGE_DB_NAME = 'gory_pair_room_images_v1';
const IMAGE_STORE_NAME = 'images';
const MAX_MESSAGE_LENGTH = 2000;
const MAX_IMAGE_SIZE = 8 * 1024 * 1024;
const MAX_STORED_MESSAGES = 500;
const challengePrompts = [
  '🎲 تحدي: كل واحد يذكر أجمل شيء صار له هذا الأسبوع.',
  '🎲 تحدي: اكتبوا 3 أشياء تحبونها، وخمنوا الشيء المشترك بينكم.',
  '🎲 هذا أو ذاك: طلعة بحر 🌊 أو جلسة ألعاب 🎮؟ اختاروا واكتبوا السبب.',
  '🎲 هذا أو ذاك: سفر للماضي ⏳ أو للمستقبل 🚀؟',
  '🎲 تحدي: أول واحد يرسل اسم فيلم أو لعبة يبدأ بحرف تختارونه يفوز.',
  '🎲 تحدي: كل واحد يرسل إيموجي يصف مزاجه، والثاني يخمن السبب.',
  '🎲 تحدي: اختاروا رقمًا من 1 إلى 10، ثم اكتبوا أمنية صغيرة مرتبطة فيه.'
];
const riddles = [
  '🧩 فزورة بيننا: له أسنان ولا يعض، وش هو؟ كل واحد يرسل تخمينه!',
  '🧩 فزورة بيننا: شيء له عين ولا يرى، وش هو؟',
  '🧩 فزورة بيننا: يمشي بلا رجلين ويبكي بلا عينين، وش هو؟',
  '🧩 فزورة بيننا: شيء إذا نطقت اسمه اختفى، وش هو؟'
];
const choices = [
  ['🍕 بيتزا', '🍔 برغر'], ['🌊 بحر', '🏔️ جبل'], ['🎬 فيلم', '🎮 لعبة'],
  ['🌅 شروق', '🌙 سهر'], ['✈️ سفر', '🏡 جلسة بيت'], ['🍦 آيسكريم', '🍰 كيك']
];

const $ = id => document.getElementById(id);
const isPhone = /Android|iPhone|iPod|Mobile/i.test(navigator.userAgent);
let currentSpeaker = isPhone ? 'جوري' : 'أنا';
let roomMessages = [];
let roomChannel;
let pendingImage = null;
let imageDatabasePromise;
let imageObjectUrls = [];

function openImageDatabase() {
  if (!('indexedDB' in window)) {
    return Promise.reject(new Error('تخزين الصور غير مدعوم في هذا المتصفح.'));
  }
  if (!imageDatabasePromise) {
    imageDatabasePromise = new Promise((resolve, reject) => {
      const request = indexedDB.open(IMAGE_DB_NAME, 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(IMAGE_STORE_NAME)) {
          request.result.createObjectStore(IMAGE_STORE_NAME);
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('تعذر فتح تخزين الصور.'));
    });
  }
  return imageDatabasePromise;
}

async function saveImage(file) {
  const database = await openImageDatabase();
  const imageId = crypto.randomUUID();
  await new Promise((resolve, reject) => {
    const transaction = database.transaction(IMAGE_STORE_NAME, 'readwrite');
    transaction.objectStore(IMAGE_STORE_NAME).put(file, imageId);
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error || new Error('تعذر حفظ الصورة.'));
    transaction.onabort = () => reject(transaction.error || new Error('توقف حفظ الصورة.'));
  });
  return imageId;
}

async function loadImage(imageId) {
  const database = await openImageDatabase();
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(IMAGE_STORE_NAME, 'readonly');
    const request = transaction.objectStore(IMAGE_STORE_NAME).get(imageId);
    request.onsuccess = () => resolve(request.result || null);
    request.onerror = () => reject(request.error || new Error('تعذر قراءة الصورة.'));
  });
}

async function deleteImage(imageId) {
  if (!imageDatabasePromise) return;
  const database = await imageDatabasePromise;
  await new Promise(resolve => {
    const transaction = database.transaction(IMAGE_STORE_NAME, 'readwrite');
    transaction.objectStore(IMAGE_STORE_NAME).delete(imageId);
    transaction.oncomplete = resolve;
    transaction.onerror = resolve;
  });
}

async function clearSavedImages() {
  if (!imageDatabasePromise) return;
  const database = await imageDatabasePromise;
  await new Promise((resolve, reject) => {
    const transaction = database.transaction(IMAGE_STORE_NAME, 'readwrite');
    transaction.objectStore(IMAGE_STORE_NAME).clear();
    transaction.oncomplete = resolve;
    transaction.onerror = () => reject(transaction.error || new Error('تعذر مسح الصور.'));
  });
}

function setStatus(message, kind = '') {
  const node = $('pairStatus');
  node.textContent = message;
  node.className = `pair-status ${kind}`.trim();
}

function readMessages() {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
    return Array.isArray(parsed) ? parsed.filter(message =>
      message && (typeof message.body === 'string' || typeof message.imageId === 'string') &&
      typeof message.createdAt === 'string' &&
      ['أنا', 'جوري'].includes(message.speaker)
    ).slice(-MAX_STORED_MESSAGES) : [];
  } catch {
    return [];
  }
}

async function renderMessages() {
  const container = $('pairMessages');
  const fragment = document.createDocumentFragment();
  imageObjectUrls.forEach(url => URL.revokeObjectURL(url));
  imageObjectUrls = [];

  const rows = await Promise.all(roomMessages.map(async message => {
    const ownMessage = message.speaker === currentSpeaker;
    const row = document.createElement('article');
    row.className = `pair-message${ownMessage ? ' own' : ''}`;
    row.dataset.id = message.id;

    const meta = document.createElement('div');
    meta.className = 'pair-message-meta';
    const author = document.createElement('strong');
    author.textContent = ownMessage ? `${message.speaker} (هذا الجهاز)` : message.speaker;
    const time = document.createElement('time');
    time.dateTime = message.createdAt;
    time.textContent = new Date(message.createdAt).toLocaleString('ar-SA', {
      dateStyle: 'medium',
      timeStyle: 'short'
    });
    meta.append(author, time);

    if (message.imageId) {
      try {
        const imageBlob = await loadImage(message.imageId);
        if (imageBlob) {
          const image = document.createElement('img');
          image.className = 'pair-message-image';
          image.alt = message.imageName || 'صورة مرفقة';
          const objectUrl = URL.createObjectURL(imageBlob);
          imageObjectUrls.push(objectUrl);
          image.src = objectUrl;
          row.append(image);
        } else {
          const missing = document.createElement('p');
          missing.textContent = 'الصورة غير متاحة في تخزين هذا المتصفح.';
          row.append(missing);
        }
      } catch {
        const missing = document.createElement('p');
        missing.textContent = 'تعذر تحميل الصورة من هذا الجهاز.';
        row.append(missing);
      }
    }

    if (message.body) {
      const body = document.createElement('p');
      body.textContent = message.body;
      row.append(body);
    }
    return row;
  }));
  rows.forEach(row => fragment.append(row));

  container.replaceChildren(fragment);
  container.scrollTop = container.scrollHeight;
}

function persistMessages() {
  try {
    roomMessages = roomMessages.slice(-MAX_STORED_MESSAGES);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(roomMessages));
    roomChannel?.postMessage({ type: 'messages-updated' });
    renderMessages();
    return true;
  } catch {
    setStatus('تعذر الحفظ على هذا الجهاز. قد تكون مساحة المتصفح ممتلئة.', 'error');
    return false;
  }
}

async function sendMessage(body, imageFile = null) {
  const text = body.trim();
  if ((!text && !imageFile) || text.length > MAX_MESSAGE_LENGTH) {
    setStatus('اكتب رسالة أو اختر صورة، والرسالة لا تتجاوز 2000 حرف.', 'error');
    return;
  }

  let imageId = null;
  if (imageFile) {
    if (!imageFile.type.startsWith('image/')) return setStatus('اختر ملف صورة صالحًا.', 'error');
    if (imageFile.size > MAX_IMAGE_SIZE) return setStatus('حجم الصورة يتجاوز 8 ميغابايت.', 'error');
    try {
      imageId = await saveImage(imageFile);
    } catch (error) {
      return setStatus(error.message || 'تعذر حفظ الصورة على هذا الجهاز.', 'error');
    }
  }

  roomMessages.push({
    id: `${Date.now()}-${crypto.randomUUID()}`,
    speaker: currentSpeaker,
    body: text,
    ...(imageId ? { imageId, imageName: imageFile.name } : {}),
    createdAt: new Date().toISOString()
  });

  if (persistMessages()) {
    $('pairComposer').value = '';
    pendingImage = null;
    $('pairImageInput').value = '';
    $('pairImagePreview').textContent = '';
    $('pairComposer').focus();
    setStatus('انحفظت الرسالة على هذا الجهاز.', 'success');
  } else if (imageId) {
    await deleteImage(imageId);
  }
}

function appendPrompt(items, prefix = '') {
  const prompt = items[Math.floor(Math.random() * items.length)];
  sendMessage(prefix ? `${prefix} ${prompt}` : prompt);
}

function startLocalRoom() {
  const authRoot = $('pairAuth');
  const roomRoot = $('pairRoom');
  if (!authRoot || !roomRoot) return;

  roomMessages = readMessages();
  renderMessages();
  authRoot.hidden = true;
  roomRoot.hidden = false;
  $('pairSelfName').textContent = currentSpeaker;
  $('pairSignOut').hidden = false;
  $('pairSignOut').textContent = 'بدّل الطرف';
  setStatus(isPhone
    ? 'بدأت باسم جوري لأن هذا جهاز جوال. بدّل الطرف عند الحاجة.'
    : 'بدأت باسم أنا لأن هذا جهاز كمبيوتر. بدّل الطرف عند الحاجة.');

  if ('BroadcastChannel' in window) {
    roomChannel = new BroadcastChannel('gory-pair-room-local');
    roomChannel.addEventListener('message', event => {
      if (event.data?.type === 'messages-updated') {
        roomMessages = readMessages();
        renderMessages();
      }
    });
  }

  window.addEventListener('storage', event => {
    if (event.key === STORAGE_KEY) {
      roomMessages = readMessages();
      renderMessages();
    }
  });

  $('pairSignOut').addEventListener('click', () => {
    currentSpeaker = currentSpeaker === 'أنا' ? 'جوري' : 'أنا';
    $('pairSelfName').textContent = currentSpeaker;
    roomMessages = readMessages();
    renderMessages();
    setStatus(`تغيّر الطرف إلى ${currentSpeaker}. المحادثة باقية على هذا الجهاز.`);
    $('pairComposer').focus();
  });

  $('pairSendForm').addEventListener('submit', event => {
    event.preventDefault();
    sendMessage($('pairComposer').value, pendingImage);
  });

  $('pairAttachImage').addEventListener('click', () => $('pairImageInput').click());
  $('pairImageInput').addEventListener('change', event => {
    pendingImage = event.target.files?.[0] || null;
    if (pendingImage && !pendingImage.type.startsWith('image/')) {
      pendingImage = null;
      event.target.value = '';
      return setStatus('اختر ملف صورة صالحًا.', 'error');
    }
    if (pendingImage && pendingImage.size > MAX_IMAGE_SIZE) {
      pendingImage = null;
      event.target.value = '';
      return setStatus('حجم الصورة يتجاوز 8 ميغابايت.', 'error');
    }
    $('pairImagePreview').textContent = pendingImage ? `الصورة جاهزة: ${pendingImage.name}` : '';
  });

  $('pairChallenge').addEventListener('click', () => appendPrompt(challengePrompts));
  $('pairWouldRather').addEventListener('click', () => {
    const pair = choices[Math.floor(Math.random() * choices.length)];
    sendMessage(`⚖️ هذا أو ذاك؟ ${pair[0]} أو ${pair[1]} — بدّل الطرف واكتب اختيارك!`);
  });
  $('pairRiddle').addEventListener('click', () => appendPrompt(riddles));

  $('pairClear').addEventListener('click', async () => {
    if (!window.confirm('تمسح كل رسائل الغرفة المحفوظة على هذا الجهاز؟')) return;
    try {
      await clearSavedImages();
      roomMessages = [];
      localStorage.removeItem(STORAGE_KEY);
      roomChannel?.postMessage({ type: 'messages-updated' });
      renderMessages();
      setStatus('انمسحت رسائل وصور هذا الجهاز.', 'success');
    } catch {
      setStatus('تعذر مسح الرسائل من تخزين المتصفح.', 'error');
    }
  });
}

startLocalRoom();
