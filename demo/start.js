// Loading either demo is inert until a real click (or keyboard activation).
function startDemo(connect) {
  const button = document.getElementById("start");
  button.addEventListener("click", (event) => {
    if (!event.isTrusted || window.top !== window || button.disabled) return;
    button.disabled = true;
    button.hidden = true;
    connect(new EventSource("/events?ticket=" + encodeURIComponent(button.dataset.ticket)));
  });
}
