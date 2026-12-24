import axios from 'axios';

export interface Order { id: string; total: number; status: 'open' | 'paid' }

export async function placeOrder(itemId: string, qty: number) {
  const res = await fetch('/api/orders', { method: 'POST', body: JSON.stringify({ itemId, qty }) });
  return res.json();
}

export async function loadOrder(id: string) {
  const { data } = await axios.get<Order>(`/api/orders/${id}`);
  return data.total;
}

export async function refund(id: string) {
  return axios.post('/api/refunds', { orderId: id });
}

export async function changeOrder(id: string) {
  return axios.put(`/api/orders/${id}`, { status: 'paid' });
}
