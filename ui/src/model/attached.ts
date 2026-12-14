import { platformName } from "../../../src/contract/inbox/index";

// why: the console's own reading of `GET /v1/attached-phones` and of `POST /v1/devices`' answer,
// only the fields it words a dialog and a toast from; the contract's shapes stay the daemon's.
export type PhonePlatform = "ios" | "android";

export interface AttachedPhones {
  readonly phones: readonly { readonly platform: PhonePlatform; readonly id: string }[];
  readonly unreadable: readonly { readonly platform: PhonePlatform; readonly message: string }[];
}

export interface EnrolledPhone {
  readonly id: string;
  readonly driverDeviceId: string;
  readonly platform: PhonePlatform;
  readonly model: string;
  readonly osVersion: string;
  readonly class: "phone" | "tablet";
  readonly appCount: number;
  readonly reenrolled: boolean;
  readonly tags: readonly string[];
}

export interface PhoneChoice {
  readonly platform: PhonePlatform;
  readonly id: string;
  readonly label: string;
}

// why: the dialog lists each phone by its platform and id, the two things the list holds.
export function phoneChoices(answer: AttachedPhones): readonly PhoneChoice[] {
  return answer.phones.map((phone) => ({
    id: phone.id,
    label: `${platformName(phone.platform)} ${phone.id}`,
    platform: phone.platform,
  }));
}

// why: the lines under the list: each platform the daemon could not read, then a refused read with
// the daemon's own message.
export function attachedNotes(
  answer: AttachedPhones | undefined,
  refusal: string | undefined,
): readonly string[] {
  return [
    ...(answer?.unreadable ?? []).map(
      (entry) => `${platformName(entry.platform)} phones could not be listed: ${entry.message}`,
    ),
    ...(refusal === undefined ? [] : [refusal]),
  ];
}
