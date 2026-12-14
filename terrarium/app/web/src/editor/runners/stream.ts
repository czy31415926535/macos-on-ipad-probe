// printf (used by JSCPP) does an instanceof check even with string output.
// We never pass a Node stream; only supply the type it checks against.
export class Stream {}
