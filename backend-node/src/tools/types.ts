export interface Tool<I, O> {
  name: string;
  description: string;
  run(input: I): Promise<O>;
}
