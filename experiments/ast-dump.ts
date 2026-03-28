import Parser from "tree-sitter";
import TypeScript from "tree-sitter-typescript";

const parser = new Parser();
parser.setLanguage(TypeScript.tsx);

const source = `
function App() {
  const x = \`hello\`;
  return (<div className="flex items-center" size={5} data={someVar} onClick={() => doStuff()}>
    <span>{text}</span>
  </div>);
}
`;

const tree = parser.parse(source);

function dump(node: any, indent = 0) {
  const prefix = " ".repeat(indent);
  const text = node.text?.slice(0, 80);
  console.log(`${prefix}${node.type} [${node.startIndex}-${node.endIndex}] ${JSON.stringify(text)}`);
  for (let i = 0; i < node.childCount; i++) {
    dump(node.child(i), indent + 2);
  }
}

dump(tree.rootNode);
