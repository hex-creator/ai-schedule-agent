import ts from "typescript"
import tseslint from "typescript-eslint"

const explicitTypeArguments = {
  meta: {
    type: "problem",
    schema: [],
    messages: { missing: "调用项目自定义的泛型函数 {{name}} 时，请显式传入类型参数。" }
  },
  create(context) {
    const services = context.sourceCode.parserServices
    const program = services.program
    const checker = program.getTypeChecker()
    return {
      CallExpression(node) {
        if (node.typeArguments?.params.length) return
        const call = services.esTreeNodeToTSNodeMap.get(node)
        const declaration = checker.getResolvedSignature(call)?.getDeclaration()
        if (!declaration?.typeParameters?.length) return
        const source = declaration.getSourceFile()
        if (program.isSourceFileDefaultLibrary(source) || program.isSourceFileFromExternalLibrary(source)) return
        const callee = checker.getNonNullableType(services.getTypeAtLocation(node.callee))
        if (!callee.getCallSignatures().some(signature => signature.typeParameters?.length)) return
        context.report({
          node: node.callee,
          messageId: "missing",
          data: { name: context.sourceCode.getText(node.callee) }
        })
      }
    }
  }
}

const noGenericError = {
  meta: {
    type: "problem",
    schema: [],
    messages: { generic: "禁止直接创建 Error。请使用 packages/agent-core/src/errors.ts 中对应的 AgentError 子类。" }
  },
  create(context) {
    const services = context.sourceCode.parserServices
    return {
      "CallExpression, NewExpression"(node) {
        if (node.callee.type === "Super") return
        const type = services.getTypeAtLocation(node.callee)
        if (type.getSymbol()?.name === "ErrorConstructor") {
          context.report({ node, messageId: "generic" })
        }
      }
    }
  }
}

const noIndirectAny = {
  meta: {
    type: "problem",
    schema: [],
    messages: { indirect: "此类型解析为 any。请使用具体类型或 unknown。" }
  },
  create(context) {
    const services = context.sourceCode.parserServices
    return {
      "TSTypeReference, TSIndexedAccessType, TSTypeQuery"(node) {
        const type = services.getTypeAtLocation(node)
        if (type.flags & ts.TypeFlags.Any) {
          context.report({ node, messageId: "indirect" })
        }
      }
    }
  }
}

export default [
  {
    files: ["**/*.{ts,mts,cts,tsx}"],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname
      }
    },
    plugins: {
      "@typescript-eslint": tseslint.plugin,
      project: {
        rules: {
          "explicit-type-arguments": explicitTypeArguments,
          "no-generic-error": noGenericError,
          "no-indirect-any": noIndirectAny
        }
      }
    },
    rules: {
      "project/explicit-type-arguments": "error",
      "project/no-generic-error": "error",
      "@typescript-eslint/only-throw-error": ["error", {
        allowThrowingAny: false,
        allowThrowingUnknown: false
      }],
      "@typescript-eslint/prefer-promise-reject-errors": "error",
      "project/no-indirect-any": "error",
      "@typescript-eslint/explicit-function-return-type": ["error", {
        allowTypedFunctionExpressions: false,
        allowHigherOrderFunctions: false,
        allowDirectConstAssertionInArrowFunctions: false
      }],
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/no-unsafe-assignment": "error",
      "@typescript-eslint/no-unsafe-argument": "error",
      "@typescript-eslint/no-unsafe-call": "error",
      "@typescript-eslint/no-unsafe-member-access": "error",
      "@typescript-eslint/no-unsafe-return": "error",
      "@typescript-eslint/no-unsafe-type-assertion": "error",
      "@typescript-eslint/use-unknown-in-catch-callback-variable": "error"
    }
  }
]
