// Which of two things this page saw first: a request going out or a frame landing. Wall-clock
// milliseconds tie when both happen in the same millisecond; this counter never does.
let last = 0;
export const arrivalMark = () => ++last;
