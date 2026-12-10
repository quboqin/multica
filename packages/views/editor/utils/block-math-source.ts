// Shared by the tokenizer and chunk boundaries so both accept the same delimiters.
export const blockMathPattern = /^\$\$[ \t]*\n?([\s\S]+?)\n?\$\$(?:\n|$)/;
