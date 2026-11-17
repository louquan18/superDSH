export interface ToolDef {
    name: string;
    description: string;
    parameters: any;
    output: {
        schema: any;
        render: (args: any, value: any) => any[];
    };
    execute: (args: any, exec: any) => Promise<any>;
}
export declare function textContent(value: any): any[];
export declare function objectOutput(): any;
export declare function defineTool(input: {
    name: string;
    description: string;
    parameters: any;
    execute: (args: any, exec: any) => Promise<any>;
}): ToolDef;
export declare const STRING_ARRAY: {
    readonly type: "array";
    readonly items: {
        readonly type: "string";
    };
};
/**
 * 「字符串或字符串数组」（I-39）。
 *
 * 模型的死因是长中文列表里漏引号（`done: 开始排查` → 整个 turn 因 JSON 解析失败挂掉）。
 * 允许直接给一个字符串，等于把「必须写嵌套数组」降成「写一句话」，坏 JSON 的概率显著下降；
 * 同时保留数组形式，老调用不受影响。插件内部统一归一化成数组（`parseReportStatus`）。
 */
export declare const STRING_OR_ARRAY: {
    readonly anyOf: readonly [{
        readonly type: "string";
    }, {
        readonly type: "array";
        readonly items: {
            readonly type: "string";
        };
    }];
};
