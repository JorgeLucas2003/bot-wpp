const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const STEPS = $$("nav a").map((link) => link.dataset.step);

let state;
const connected = { whatsapp: false, agenda: false };

async function call(method, path, body) {
  let response;
  try {
    response = await fetch(path, {
      method,
      headers: { "x-painel": "1", ...(body && { "content-type": "application/json" }) },
      body: body && JSON.stringify(body),
    });
  } catch {
    throw new Error("O painel foi fechado. Abra de novo com npm run painel.");
  }
  const data = await response.json();
  if (response.ok || data.issues) return data;
  throw new Error(data.error ?? "Algo deu errado. Tente de novo.");
}

function notice(message = "") {
  $("#notice").textContent = message;
  $("#notice").hidden = !message;
}

/** Roda uma ação de um botão: trava o botão e mostra o erro, se houver. */
async function run(button, action) {
  notice();
  button.disabled = true;
  try {
    await action();
  } catch (error) {
    notice(error.message);
  } finally {
    button.disabled = false;
  }
}

// --- Etapas ---

function show() {
  const step = STEPS.includes(location.hash.slice(1)) ? location.hash.slice(1) : STEPS[0];
  for (const id of STEPS) $(`#${id}`).hidden = id !== step;
  for (const link of $$("nav a")) {
    if (link.dataset.step === step) link.setAttribute("aria-current", "step");
    else link.removeAttribute("aria-current");
  }
  notice();
  if (step === "whatsapp") void checkWhatsapp();
  else stopQr();
  if (step === "agenda") void checkAgenda();
}

function mark() {
  const { values, filled, issues, business } = state;
  const done = {
    escritorio: Boolean(business.name && (business.about || business.sections.length > 0)),
    atendimento: Boolean(values.ALLOWED_PHONES && values.ADMIN_WHATSAPP) && !issues.some((i) => i.field in values),
    ia: filled.GEMINI_API_KEY,
    ...connected,
  };
  for (const link of $$("nav a")) {
    link.classList.toggle("done", done[link.dataset.step]);
    link.title = done[link.dataset.step] ? "Pronto" : "Falta configurar";
  }
  $("#office").textContent = business.name;
  $("#bot").classList.toggle("on", state.botRunning);
  $("#bot").textContent = state.botRunning ? "Bot ligado" : "Bot desligado. Para ligar: npm run dev";
}

async function refresh() {
  state = await call("GET", "/api/estado");
  mark();
}

// --- Formulários ---

function fillConfig() {
  for (const input of $$("[data-config] [name]")) {
    const value = state.values[input.name] ?? "";
    if (input.type === "checkbox") input.checked = value === "true";
    else if (input.type === "password") {
      input.value = "";
      input.placeholder = state.filled[input.name] ? "Preenchida. Escreva só para trocar" : "";
    } else input.value = input.name === "ALLOWED_PHONES" ? value.split(",").join("\n") : value;
  }
  const days = state.values.BUSINESS_DAYS.split(",");
  for (const box of $$(".days input")) box.checked = days.includes(box.value);
  // Liberado para todos no .env: o painel mostra, mas não muda.
  const phones = $("[name=ALLOWED_PHONES]");
  phones.disabled = state.values.ALLOWED_PHONES === "*";
  if (phones.disabled) phones.value = "Todos os números";
}

function readConfig(form) {
  const changes = {};
  for (const input of $$("[name]", form)) {
    if (input.disabled || (input.type === "password" && !input.value.trim())) continue;
    changes[input.name] = input.type === "checkbox" ? String(input.checked) : input.value;
  }
  if ($(".days", form)) changes.BUSINESS_DAYS = $$(".days :checked", form).map((box) => box.value).join(",");
  return changes;
}

function showProblems(form, issues) {
  for (const old of $$(".problem", form)) old.remove();
  for (const { field, message } of issues) {
    const problem = Object.assign(document.createElement("span"), { className: "problem", textContent: sentence(field, message) });
    $(`[data-field=${field}]`, form)?.append(problem);
  }
  $(".problem", form)?.closest("[data-field]").querySelector("input, textarea").focus();
}

function sentence(field, message) {
  if (field === "BUSINESS_DAYS") return "Escolha pelo menos um dia.";
  if (field === "BUSINESS_END") return "Precisa ser depois do começo.";
  if (field === "ALLOWED_PHONES" || field === "ADMIN_WHATSAPP") return "Confira o número: comece com 55 e o DDD.";
  return `${message[0].toUpperCase()}${message.slice(1)}.`;
}

function saved(form) {
  const label = $(".saved", form);
  label.textContent = state.botRunning ? "Salvo. Reinicie o bot para valer." : "Salvo.";
  setTimeout(() => (label.textContent = ""), 6000);
}

for (const form of $$("[data-config]")) {
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void run($(".actions button", form), async () => {
      const { issues = [] } = await call("POST", "/api/configuracao", readConfig(form));
      showProblems(form, issues);
      if (issues.length > 0) return;
      await refresh();
      fillConfig();
      saved(form);
    });
  });
}

function addSection({ title = "", text = "" } = {}) {
  const topic = $("#section-template").content.cloneNode(true).firstElementChild;
  $("[data-part=title]", topic).value = title;
  $("[data-part=text]", topic).value = text;
  $("[data-remove]", topic).addEventListener("click", () => topic.remove());
  $("#sections").append(topic);
  return topic;
}

function fillBusiness() {
  const form = $("#business");
  form.elements.name.value = state.business.name;
  form.elements.about.value = state.business.about;
  $("#sections").replaceChildren();
  state.business.sections.forEach(addSection);
}

$("#add-section").addEventListener("click", () => $("input", addSection()).focus());
$("#business").addEventListener("submit", (event) => {
  event.preventDefault();
  const form = event.target;
  void run($(".actions button", form), async () => {
    if (!form.elements.name.value.trim()) {
      form.elements.name.focus();
      throw new Error("Escreva o nome do escritório.");
    }
    await call("POST", "/api/escritorio", {
      name: form.elements.name.value,
      about: form.elements.about.value,
      sections: $$(".topic", form).map((t) => ({ title: $("[data-part=title]", t).value, text: $("[data-part=text]", t).value })),
    });
    await refresh();
    fillBusiness();
    saved(form);
  });
});

// --- WhatsApp ---

let qrTimer;
let qrRound = 0;

function stopQr() {
  qrRound++;
  clearTimeout(qrTimer);
  $("#qr-area").hidden = true;
}

function whatsappState(isConnected, message) {
  connected.whatsapp = isConnected;
  $("#whatsapp-state").textContent = message ?? (isConnected ? "WhatsApp conectado." : "Nenhum WhatsApp conectado.");
  $("#whatsapp-state").classList.toggle("on", isConnected);
  $("#connect-whatsapp").hidden = isConnected;
  mark();
}

async function checkWhatsapp() {
  try {
    whatsappState((await call("GET", "/api/whatsapp")).connected);
  } catch (error) {
    whatsappState(false, error.message);
  }
}

async function nextQr(round) {
  const { connected: done, svg } = await call("POST", "/api/whatsapp/qr");
  if (round !== qrRound) return; // a pessoa saiu desta etapa
  if (done) {
    stopQr();
    return whatsappState(true);
  }
  if (svg) $("#qr").src = `data:image/svg+xml,${encodeURIComponent(svg)}`;
  $("#qr").hidden = !$("#qr").src;
  $("#qr-wait").hidden = !$("#qr").hidden;
  qrTimer = setTimeout(() => nextQr(round).catch(qrFailed), 2500);
}

function qrFailed(error) {
  stopQr();
  $("#connect-whatsapp").hidden = false;
  notice(error.message);
}

$("#connect-whatsapp").addEventListener("click", (event) =>
  run(event.target, async () => {
    await call("POST", "/api/whatsapp/preparar");
    $("#qr").removeAttribute("src");
    $("#qr").hidden = true;
    $("#qr-wait").hidden = false;
    $("#qr-area").hidden = false;
    event.target.hidden = true;
    await nextQr(++qrRound).catch(qrFailed);
  }),
);

// --- Agenda ---

async function checkAgenda() {
  const label = $("#agenda-state");
  try {
    const { connected: done, error } = await call("GET", "/api/agenda");
    connected.agenda = done;
    label.textContent = done ? "Agenda conectada." : "Nenhuma agenda conectada.";
    if (error) notice(error);
  } catch (error) {
    connected.agenda = false;
    label.textContent = error.message;
  }
  label.classList.toggle("on", connected.agenda);
  $("#connect-google").textContent = connected.agenda ? "Trocar de conta" : "Entrar com o Google";
  $("#connect-google").classList.toggle("quiet", connected.agenda);
  mark();
}

$("#connect-google").addEventListener("click", (event) =>
  run(event.target, async () => {
    location.href = (await call("POST", "/api/agenda/entrar")).url;
  }),
);

// --- Início ---

try {
  await refresh();
  fillBusiness();
  fillConfig();
  $("#google-keys").open = !(state.filled.GOOGLE_CLIENT_ID && state.filled.GOOGLE_CLIENT_SECRET);
  if (location.search) history.replaceState(null, "", location.pathname + location.hash);
  addEventListener("hashchange", show);
  show();
  // As marcas das etapas que dependem de outros serviços.
  if (location.hash !== "#whatsapp") void checkWhatsapp();
  if (location.hash !== "#agenda") void checkAgenda();
} catch (error) {
  notice(error.message);
}
