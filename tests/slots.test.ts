import assert from "node:assert/strict";
import { test } from "node:test";
import { freeSlots, slotStartingAt, type BusinessHours } from "../src/modules/calendar/slots.js";

const hours: BusinessHours = {
  TIMEZONE: "America/Recife",
  BUSINESS_START: "09:00",
  BUSINESS_END: "18:00",
  BUSINESS_DAYS: [1, 2, 3, 4, 5],
  MEETING_MINUTES: 45,
};
// 2027-01-04 é segunda-feira.
const at = (time: string, day = "2027-01-04") => new Date(`${day}T${time}:00-03:00`);
const local = (d: Date) => new Date(d.getTime() - 3 * 3_600_000).toISOString().slice(11, 16);
const day = { start: at("00:00"), end: at("00:00", "2027-01-05") };

test("um dia útil livre tem 12 horários, de 09:00 a 17:15", () => {
  const slots = freeSlots(day, [], hours).map((s) => local(s.start));
  assert.equal(slots.length, 12);
  assert.deepEqual([slots[0], slots[1], slots.at(-1)], ["09:00", "09:45", "17:15"]);
});

test("não oferece sábado nem domingo", () => {
  const weekend = { start: at("00:00", "2027-01-09"), end: at("00:00", "2027-01-11") };
  assert.deepEqual(freeSlots(weekend, [], hours), []);
});

test("um compromisso tira todos os horários em que encosta, e só eles", () => {
  const busy = [
    { start: at("10:00"), end: at("10:40") }, // dentro de 09:45 e 10:30
    { start: at("12:00"), end: at("12:45") }, // exatamente um horário
  ];
  const slots = freeSlots(day, busy, hours).map((s) => local(s.start));
  assert.deepEqual(slots.slice(0, 4), ["09:00", "11:15", "12:45", "13:30"]);
});

test("respeita um período que começa no meio do dia", () => {
  const slots = freeSlots({ start: at("16:00"), end: day.end }, [], hours).map((s) => local(s.start));
  assert.deepEqual(slots, ["16:30", "17:15"]);
});

test("só reconhece inícios que estão na grade", () => {
  assert.ok(slotStartingAt(at("09:45"), hours));
  assert.equal(slotStartingAt(at("10:00"), hours), null);
  assert.equal(slotStartingAt(at("18:00"), hours), null);
  assert.equal(slotStartingAt(at("09:00", "2027-01-09"), hours), null);
});
