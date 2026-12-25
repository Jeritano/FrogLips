import { describe, expect, it } from "vitest";
import { asksWhichModel, identityPrompt } from "../model-identity";

describe("asksWhichModel", () => {
  it.each([
    "Which model are you?",
    "what are you",
    "Who are you and who made you?",
    "Are you ChatGPT?",
    "are you an AI",
    "What version are you?",
    "what model is this",
    "Which LLM am I talking to?",
    "What's your name?",
    "Tell me about yourself",
    "¿Qué modelo eres?",
    "Wer bist du?",
  ])("sees a question about the model in %j", (q) => {
    expect(asksWhichModel(q)).toBe(true);
  });

  it.each([
    "What is the capital of France?",
    "Say only: banana",
    "hello",
    "Build a data model for a shop",
    "Which version of Python should I use?",
    "Write a class called Model with a name field",
    "What files are in this folder?",
    "how are you today?",
    "Compare Claude and Llama",
  ])("leaves %j alone", (q) => {
    expect(asksWhichModel(q)).toBe(false);
  });

  it("names the exact model", () => {
    expect(identityPrompt("hermes3:8b")).toContain('"hermes3:8b"');
  });
});
