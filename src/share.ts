import { $, notice } from './ui';
import { redact } from './privacy';

export function review(text: string) {
  const dialog = $<HTMLDialogElement>('#shareDialog');
  const area = $<HTMLTextAreaElement>('#excerpt');
  const result = redact(text);
  area.value = result.text;
  $('#review').textContent = `已遮盖 ${result.changed} 行 · 请复核业务内容、姓名及未识别的敏感信息`;
  $('#shareStatus').textContent = '';
  $('#closeShare').onclick = () => dialog.close();
  const copy = $<HTMLButtonElement>('#copyReview');
  copy.disabled = false;
  copy.onclick = async () => {
    if (!area.value.trim()) return;
    copy.disabled = true;
    try {
      await navigator.clipboard.writeText(area.value);
      dialog.close();
      notice('已复制预览内容');
    } catch {
      $('#shareStatus').textContent = '剪贴板不可用';
    } finally { copy.disabled = false; }
  };
  dialog.onclose = () => { area.value = ''; };
  dialog.showModal();
  area.focus();
  area.setSelectionRange(0,0);
}
