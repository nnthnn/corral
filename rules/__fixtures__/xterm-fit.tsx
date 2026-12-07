// Fixture for ts-xterm-fit-with-border-box.
export const plain = () => <div className="xterm-fit p-1" />; // GOOD
export const fitting = () => <div className="xterm-fit box-border p-1" />; // BAD
export const reversed = () => <div className="box-border xterm-fit p-1" />; // BAD
export const other = () => <div className="box-border p-1" />; // GOOD
export const boxContent = () => <div className="xterm-fit box-content" />; // GOOD
export const lookalike = () => <div className="my-xterm-fit box-border" />; // GOOD
const split = "xterm-fit"; // GOOD: the other token is in a different literal
const alsoSplit = "box-border";
