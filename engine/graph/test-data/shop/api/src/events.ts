import { Kafka } from 'kafkajs';

const producer = new Kafka({ brokers: [process.env.KAFKA_BROKER!] }).producer();

export async function announce(orderId: string) {
  await producer.send({ topic: 'order.created', messages: [{ value: JSON.stringify({ orderId }) }] });
}
