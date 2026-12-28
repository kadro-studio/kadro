// Names that commands had in earlier versions, so that people who learned them still find the command (the command
// palette, the search of the Shortcuts window). They are only searched in, never shown.

/** Command id (keymap.ts) → its earlier names in Ukrainian, English and Russian, one after another. */
export const OLD_NAMES: Readonly<Record<string, string>> = {
  import: 'Імпорт медіа | Import media | Импорт медиа',
  pasteAttrs: 'Вставити атрибути | Paste attributes | Вставить атрибуты',
  rippleDelete: 'Видалити зі зсувом | Ripple delete | Удалить со сдвигом',
  split: 'Розрізати за курсором | Разрезать по курсору',
  markIn: 'Мітка входу | Mark in | Метка входа',
  markOut: 'Мітка виходу | Mark out | Метка выхода',
  clearMarks: 'Зняти мітки входу/виходу | Clear in/out | Снять метки входа/выхода',
  snapping: 'Прив’язка | Toggle snapping | Привязка',
  linking: 'Зв’язані кліпи | Linked clips | Связанные клипы',
};
