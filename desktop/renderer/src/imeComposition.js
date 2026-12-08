export function isComposing(event) {
  return Boolean(event.isComposing || event.nativeEvent?.isComposing || event.keyCode === 229);
}

export function holdComposingEnter(event) {
  if (event.key === 'Enter' && isComposing(event)) event.preventDefault();
}
